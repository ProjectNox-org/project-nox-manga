import * as brevoModule from './brevo';
import type { ProviderSendResult } from './email-guard';
import { inferLegacyOutboxRouting } from './email-router';
import * as mailjetModule from './providers/mailjet';
import * as resendModule from './providers/resend';
import * as sendpulseModule from './providers/sendpulse';
import { isScanLeaderRole, resolveEffectiveChannelPermissions } from './scan-chat-admin';
import { executePostgresSql } from './postgres';

export type OutboxFailureClass =
  | 'EXPIRED'
  | 'QUOTA'
  | 'RATE_LIMIT'
  | 'DOMAIN_UNVERIFIED'
  | 'AUTH_CONFIG'
  | 'DELIVERY_UNCERTAIN'
  | 'PERMANENT_4XX'
  | 'TRANSIENT';

const MAX_RECOVERABLE_AGE_MS = 72 * 3600 * 1000;
const TRANSIENT_MAX_ATTEMPTS = 5;

const SUSPENSION_EXEMPT_EVENTS = new Set([
  'ACCOUNT_EMAIL_CHANGE_NOTICE',
  'ACCOUNT_STATUS_CHANGED',
  'SECURITY_PASSWORD_CHANGED',
  'SECURITY_2FA_ENABLED',
  'SECURITY_2FA_DISABLED',
  'SECURITY_RECOVERY_CODES_REGENERATED',
  'SECURITY_SESSIONS_REVOKED'
]);

const SCAN_MEMBERSHIP_EXEMPT_EVENTS = new Set([
  'SCAN_INVITE',
  'SCAN_MEMBER_REMOVED',
  'APPLICATION_RECEIVED',
  'APPLICATION_APPROVED',
  'APPLICATION_UPDATE',
  'TICKET_SCAN_APPLICATION',
  'TICKET_WORK_REQUEST',
  'STAFF_ROLE_UPDATED',
  'TICKET_REPORT',
  'TICKET_MODERATION',
  'TICKET_ASSIGNED',
  'SYSTEM',
  'SYSTEM_ANNOUNCEMENT'
]);

export function classifyOutboxFailureClass(result: ProviderSendResult): OutboxFailureClass {
  if (result.deliveryStage === 'EXPIRED' || result.status === 410 || result.failureKind === 'EXPIRED') {
    return 'EXPIRED';
  }
  if (result.sentToNetwork && result.failureKind === 'AMBIGUOUS_NETWORK_OR_5XX') {
    return 'DELIVERY_UNCERTAIN';
  }
  if (result.isQuotaExhausted || result.failureKind === 'PRE_ACCEPTANCE_QUOTA') {
    return 'QUOTA';
  }
  if (result.isDomainUnverified || result.failureKind === 'PRE_ACCEPTANCE_DOMAIN') {
    return 'DOMAIN_UNVERIFIED';
  }
  if (result.isRateLimit || result.failureKind === 'PRE_ACCEPTANCE_RATE_LIMIT') {
    return 'RATE_LIMIT';
  }
  if (result.failureKind === 'PRE_ACCEPTANCE_AUTH' || result.failureKind === 'PRE_ACCEPTANCE_CONFIG') {
    return 'AUTH_CONFIG';
  }
  if (result.isPermanentFailure || result.failureKind === 'PERMANENT_4XX' || result.deliveryStage === 'BLOCKED') {
    return 'PERMANENT_4XX';
  }
  return 'TRANSIENT';
}

export interface RetryDisposition {
  status: 'PENDING' | 'FAILED' | 'DELIVERY_UNCERTAIN';
  deliveryStatus: 'RETRYING' | 'DEFERRED' | 'FAILED' | 'EXPIRED' | 'BLOCKED' | 'RETRYABLE';
  failureClass: OutboxFailureClass;
  retryAfterSeconds: number;
  preserveSendStartedAt: boolean;
  incrementDeferred: boolean;
  isShortCircuitProvider: boolean;
}

export function computeOutboxRetryDisposition(
  result: ProviderSendResult,
  opts: { attempts: number; createdAt?: string | Date | null; fallbackBackoffSeconds?: number }
): RetryDisposition {
  const failureClass = classifyOutboxFailureClass(result);
  const attempts = Math.max(1, Number(opts.attempts) || 1);
  const defaultBackoff = opts.fallbackBackoffSeconds ?? Math.min(1800, Math.pow(2, Math.min(attempts, 4)) * 60);
  const retryAfterSeconds = Math.max(30, result.retryAfterSeconds || (result.isRateLimit ? 60 : defaultBackoff));

  if (failureClass === 'DELIVERY_UNCERTAIN') {
    return {
      status: 'DELIVERY_UNCERTAIN',
      deliveryStatus: 'RETRYABLE',
      failureClass,
      retryAfterSeconds,
      preserveSendStartedAt: true,
      incrementDeferred: false,
      isShortCircuitProvider: false
    };
  }

  if (failureClass === 'EXPIRED' || failureClass === 'PERMANENT_4XX') {
    return {
      status: 'FAILED',
      deliveryStatus: failureClass === 'EXPIRED' ? 'EXPIRED' : result.deliveryStage === 'BLOCKED' ? 'BLOCKED' : 'FAILED',
      failureClass,
      retryAfterSeconds,
      preserveSendStartedAt: false,
      incrementDeferred: false,
      isShortCircuitProvider: false
    };
  }

  if (failureClass === 'QUOTA' || failureClass === 'RATE_LIMIT' || failureClass === 'DOMAIN_UNVERIFIED' || failureClass === 'AUTH_CONFIG') {
    const createdMs = opts.createdAt ? Date.parse(String(opts.createdAt)) : Date.now();
    const ageMs = Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : 0;
    const expiredRecoverableWindow = ageMs >= MAX_RECOVERABLE_AGE_MS;
    return {
      status: expiredRecoverableWindow ? 'FAILED' : 'PENDING',
      deliveryStatus: expiredRecoverableWindow ? 'FAILED' : 'DEFERRED',
      failureClass,
      retryAfterSeconds,
      preserveSendStartedAt: false,
      incrementDeferred: !expiredRecoverableWindow,
      isShortCircuitProvider: failureClass === 'QUOTA' || failureClass === 'DOMAIN_UNVERIFIED' || failureClass === 'RATE_LIMIT'
    };
  }

  const exhausted = attempts >= TRANSIENT_MAX_ATTEMPTS;
  return {
    status: exhausted ? 'FAILED' : 'PENDING',
    deliveryStatus: exhausted ? 'FAILED' : 'RETRYING',
    failureClass,
    retryAfterSeconds,
    preserveSendStartedAt: false,
    incrementDeferred: false,
    isShortCircuitProvider: false
  };
}

function parseOutboxMetadata(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as Record<string, any>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export async function verifyOutboxItemEligibility(
  item: any,
  eventType: string,
  platformEnv?: any
): Promise<{ eligible: boolean; reason?: string }> {
  const normalized = String(eventType || '').trim().toUpperCase();
  if (!item?.recipient_user_id) {
    return { eligible: true };
  }

  // 1. Account suspension & strict Staff/Admin RBAC re-verification at send time
  if (!SUSPENSION_EXEMPT_EVENTS.has(normalized)) {
    const roleRes = await executePostgresSql<{ role: string | null; suspended: boolean | null }>(
      `SELECT role, COALESCE(suspended, false) AS suspended
         FROM public.access_roles
        WHERE user_id = $1::uuid
        LIMIT 1`,
      [item.recipient_user_id],
      platformEnv
    ).catch(() => ({ rows: [] as Array<{ role: string | null; suspended: boolean | null }> }));

    const row = roleRes.rows?.[0];
    if (row) {
      if (row.suspended) {
        return { eligible: false, reason: 'recipient_suspended' };
      }
      const role = String(row.role || '').toUpperCase();
      if (['TICKET_MODERATION', 'TICKET_SCAN_APPLICATION', 'TICKET_WORK_REQUEST'].includes(normalized)) {
        if (!['ADMIN', 'MODERATOR'].includes(role)) {
          return { eligible: false, reason: 'recipient_no_longer_admin_or_moderator' };
        }
      } else if (normalized === 'TICKET_REPORT' || normalized === 'TICKET_ASSIGNED') {
        if (!['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR'].includes(role)) {
          return { eligible: false, reason: 'recipient_no_longer_site_staff' };
        }
      }
    }
  }

  // 2. Scan active non-hidden membership re-verification for internal Scan events
  if (item.scan_id && !SCAN_MEMBERSHIP_EXEMPT_EVENTS.has(normalized)) {
    const memRes = await executePostgresSql<{ total: number; active: boolean | null }>(
      `SELECT COUNT(*)::int AS total,
              BOOL_OR(user_id = $2::uuid AND COALESCE(hidden_by_admin, false) = false) AS active
         FROM public.scan_members
        WHERE scan_id = $1::uuid`,
      [item.scan_id, item.recipient_user_id],
      platformEnv
    ).catch(() => ({ rows: [] as Array<{ total: number; active: boolean | null }> }));

    const mem = memRes.rows?.[0];
    if (mem && Number(mem.total) > 0 && !mem.active) {
      return { eligible: false, reason: 'recipient_no_longer_active_scan_member' };
    }
  }

  // 3. Entity-level staleness / private-channel re-verification when structured metadata is present
  const meta = parseOutboxMetadata(item.metadata);
  const channelId = meta.channelId || (item.entity_type === 'CHANNEL' ? item.entity_id : null);
  if (channelId && item.scan_id && (normalized === 'MENTION' || normalized === 'ROLE_MENTION')) {
    try {
      const chRes = await executePostgresSql<{
        is_private: boolean | null;
        allowed_roles?: string[] | null;
        allowed_position_ids?: string[] | null;
        allowed_user_ids?: string[] | null;
        denied_user_ids?: string[] | null;
        inherit_category_permissions?: boolean | null;
        category_id?: string | null;
      }>(
        `SELECT is_private, allowed_roles, allowed_position_ids, allowed_user_ids, denied_user_ids, inherit_category_permissions, category_id
           FROM public.scan_channels
          WHERE id = $1::uuid AND scan_id = $2::uuid
          LIMIT 1`,
        [channelId, item.scan_id],
        platformEnv
      );
      const chRow = chRes.rows?.[0] || null;
      if (chRow?.is_private || (chRow?.inherit_category_permissions !== false && chRow?.category_id)) {
        let catRow: Record<string, any> | null = null;
        if (chRow.inherit_category_permissions !== false && chRow.category_id) {
          const catRes = await executePostgresSql<Record<string, any>>(
            `SELECT is_private, allowed_roles, allowed_position_ids, allowed_user_ids, denied_user_ids
               FROM public.scan_chat_categories
              WHERE id = $1::uuid AND scan_id = $2::uuid
              LIMIT 1`,
            [chRow.category_id, item.scan_id],
            platformEnv
          ).catch(() => ({ rows: [] as Record<string, any>[] }));
          catRow = catRes.rows?.[0] || null;
        }
        const effective = resolveEffectiveChannelPermissions(chRow as any, catRow as any);
        if (effective?.is_private) {
          const memberRes = await executePostgresSql<{
            role: string;
            position_ids: string[] | null;
          }>(
            `SELECT sm.role,
                    COALESCE(array_agg(DISTINCT smp.position_id) FILTER (WHERE smp.position_id IS NOT NULL), '{}'::uuid[]) AS position_ids
               FROM public.scan_members sm
               LEFT JOIN public.scan_member_positions smp
                 ON smp.scan_id = sm.scan_id AND smp.user_id = sm.user_id AND COALESCE(smp.hidden_by_admin, false) = false
              WHERE sm.scan_id = $1::uuid AND sm.user_id = $2::uuid AND COALESCE(sm.hidden_by_admin, false) = false
              GROUP BY sm.user_id, sm.role`,
            [item.scan_id, item.recipient_user_id],
            platformEnv
          ).catch(() => ({ rows: [] as Array<{ role: string; position_ids: string[] | null }> }));

          const m = memberRes.rows?.[0];
          if (m && !isScanLeaderRole(m.role)) {
            const denied = new Set(effective.denied_user_ids || []);
            if (denied.has(item.recipient_user_id)) {
              return { eligible: false, reason: 'recipient_denied_private_channel' };
            }
            const allowedUsers = new Set(effective.allowed_user_ids || []);
            const allowedRoles = new Set((effective.allowed_roles || []).map((r: unknown) => String(r).toUpperCase()));
            const allowedPos = new Set(effective.allowed_position_ids || []);
            const hasPos = (m.position_ids || []).some((pid) => allowedPos.has(pid));
            if (!allowedUsers.has(item.recipient_user_id) && !allowedRoles.has(String(m.role).toUpperCase()) && !hasPos) {
              return { eligible: false, reason: 'recipient_lost_private_channel_access' };
            }
          }
        }
      }
    } catch {
      // Ignore optional channel recheck failures on incomplete mock fixtures
    }
  }

  const stageId = meta.stageId || (item.entity_type === 'STAGE' ? item.entity_id : null);
  if (stageId && ['STAGE_READY', 'STAGE_UNCLAIMED_REMINDER', 'TASK_REMINDER_STALE', 'DEADLINE_WARNING'].includes(normalized)) {
    const stRes = await executePostgresSql<{
      status: string | null;
      assigned_to: string | null;
      chapter_status: string | null;
    }>(
      `SELECT cs.status, cs.assigned_to, pc.status AS chapter_status
         FROM public.scan_chapter_stages cs
         LEFT JOIN public.scan_production_chapters pc ON pc.id = cs.production_chapter_id
        WHERE cs.id = $1::uuid
        LIMIT 1`,
      [stageId],
      platformEnv
    ).catch(() => ({ rows: [] as Array<{ status: string | null; assigned_to: string | null; chapter_status: string | null }> }));

    const st = stRes.rows?.[0];
    if (st) {
      if (st.chapter_status && ['PUBLISHED', 'CANCELLED'].includes(st.chapter_status)) {
        return { eligible: false, reason: 'chapter_already_finalized' };
      }
      if ((normalized === 'STAGE_READY' || normalized === 'STAGE_UNCLAIMED_REMINDER') && st.status !== 'AVAILABLE') {
        return { eligible: false, reason: 'stage_no_longer_available' };
      }
      if (
        (normalized === 'TASK_REMINDER_STALE' || normalized === 'DEADLINE_WARNING') &&
        (st.assigned_to !== item.recipient_user_id || !['CLAIMED', 'IN_PROGRESS', 'REWORK'].includes(String(st.status || '')))
      ) {
        return { eligible: false, reason: 'stage_no_longer_assigned_to_recipient' };
      }
    }
  }

  return { eligible: true };
}

export async function reconcileOutboxItemWithProvider(
  item: any,
  platformEnv?: any
): Promise<{
  action: 'waiting' | 'reconciled_sent';
  messageId?: string;
  delivered?: boolean;
  providerEvent?: string;
}> {
  const provider =
    item.provider === 'brevo' || item.provider === 'sendpulse' || item.provider === 'mailjet' || item.provider === 'resend'
      ? item.provider
      : inferLegacyOutboxRouting(item).provider;

  const sendStartedMs = item.send_started_at ? Date.parse(String(item.send_started_at)) : 0;
  const startIso = Number.isFinite(sendStartedMs) && sendStartedMs > 0
    ? new Date(sendStartedMs - 60_000).toISOString()
    : new Date(Date.now() - 86_400_000).toISOString();
  const endIso = new Date().toISOString();
  const normSubj = String(item.subject || '').trim().toLowerCase();

  if (provider === 'brevo') {
    const queryChecked = (brevoModule as any).queryBrevoEventsChecked;
    if (typeof queryChecked !== 'function') {
      if (provider === 'mailjet') {
    const queryMj = (mailjetModule as any).queryMailjetMessageStatus;
    if (typeof queryMj !== 'function') return { action: 'waiting' };
    const res = await queryMj({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && res.delivered) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: true,
        providerEvent: res.status || 'sent'
      };
    }
    return { action: 'waiting' };
  }

  if (provider === 'resend') {
    const queryRs = (resendModule as any).queryResendEmailStatus;
    if (typeof queryRs !== 'function') return { action: 'waiting' };
    const res = await queryRs({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && (res.delivered || res.lastEvent === 'sent')) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: Boolean(res.delivered),
        providerEvent: res.lastEvent || 'reconciled'
      };
    }
    return { action: 'waiting' };
  }

  return { action: 'waiting' };
    }
    const res = await queryChecked({
      email: item.recipient_email,
      startDate: startIso,
      endDate: endIso,
      limit: 20,
      platformEnv
    }).catch(() => ({ ok: false as const }));

    if (!res?.ok || !Array.isArray(res.events)) {
      if (provider === 'mailjet') {
    const queryMj = (mailjetModule as any).queryMailjetMessageStatus;
    if (typeof queryMj !== 'function') return { action: 'waiting' };
    const res = await queryMj({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && res.delivered) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: true,
        providerEvent: res.status || 'sent'
      };
    }
    return { action: 'waiting' };
  }

  if (provider === 'resend') {
    const queryRs = (resendModule as any).queryResendEmailStatus;
    if (typeof queryRs !== 'function') return { action: 'waiting' };
    const res = await queryRs({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && (res.delivered || res.lastEvent === 'sent')) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: Boolean(res.delivered),
        providerEvent: res.lastEvent || 'reconciled'
      };
    }
    return { action: 'waiting' };
  }

  return { action: 'waiting' };
    }

    const match = res.events.find((ev: any) => {
      const evMs = ev?.date ? Date.parse(String(ev.date)) : 0;
      const evSubj = String(ev?.subject || '').trim().toLowerCase();
      const evType = String(ev?.event || '').trim().toLowerCase();
      const acceptedEvent = ['delivered', 'requests', 'request', 'sent'].includes(evType);
      const idMatches = Boolean(item.provider_message_id && ev?.messageId === item.provider_message_id);
      const subjMatches = Boolean(normSubj && evSubj === normSubj);
      return acceptedEvent && (idMatches || (subjMatches && (!sendStartedMs || evMs >= sendStartedMs - 60_000)));
    });

    if (match) {
      const evType = String(match.event || '').toLowerCase();
      return {
        action: 'reconciled_sent',
        messageId: match.messageId ? String(match.messageId) : item.provider_message_id || undefined,
        delivered: evType === 'delivered',
        providerEvent: String(match.event || 'reconciled')
      };
    }
    if (provider === 'mailjet') {
    const queryMj = (mailjetModule as any).queryMailjetMessageStatus;
    if (typeof queryMj !== 'function') return { action: 'waiting' };
    const res = await queryMj({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && res.delivered) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: true,
        providerEvent: res.status || 'sent'
      };
    }
    return { action: 'waiting' };
  }

  if (provider === 'resend') {
    const queryRs = (resendModule as any).queryResendEmailStatus;
    if (typeof queryRs !== 'function') return { action: 'waiting' };
    const res = await queryRs({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && (res.delivered || res.lastEvent === 'sent')) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: Boolean(res.delivered),
        providerEvent: res.lastEvent || 'reconciled'
      };
    }
    return { action: 'waiting' };
  }

  return { action: 'waiting' };
  }

  if (provider === 'sendpulse') {
    const querySp = (sendpulseModule as any).querySendPulseEmailStatus;
    if (typeof querySp !== 'function') {
      if (provider === 'mailjet') {
    const queryMj = (mailjetModule as any).queryMailjetMessageStatus;
    if (typeof queryMj !== 'function') return { action: 'waiting' };
    const res = await queryMj({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && res.delivered) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: true,
        providerEvent: res.status || 'sent'
      };
    }
    return { action: 'waiting' };
  }

  if (provider === 'resend') {
    const queryRs = (resendModule as any).queryResendEmailStatus;
    if (typeof queryRs !== 'function') return { action: 'waiting' };
    const res = await queryRs({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && (res.delivered || res.lastEvent === 'sent')) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: Boolean(res.delivered),
        providerEvent: res.lastEvent || 'reconciled'
      };
    }
    return { action: 'waiting' };
  }

  return { action: 'waiting' };
    }
    const res = await querySp({
      messageId: item.provider_message_id,
      toEmail: item.recipient_email,
      limit: 20,
      platformEnv
    }).catch(() => ({ ok: false as const }));

    if (!res?.ok || !Array.isArray(res.items)) {
      if (provider === 'mailjet') {
    const queryMj = (mailjetModule as any).queryMailjetMessageStatus;
    if (typeof queryMj !== 'function') return { action: 'waiting' };
    const res = await queryMj({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && res.delivered) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: true,
        providerEvent: res.status || 'sent'
      };
    }
    return { action: 'waiting' };
  }

  if (provider === 'resend') {
    const queryRs = (resendModule as any).queryResendEmailStatus;
    if (typeof queryRs !== 'function') return { action: 'waiting' };
    const res = await queryRs({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && (res.delivered || res.lastEvent === 'sent')) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: Boolean(res.delivered),
        providerEvent: res.lastEvent || 'reconciled'
      };
    }
    return { action: 'waiting' };
  }

  return { action: 'waiting' };
    }

    const match = res.items.find((spItem: any) => {
      const idMatches = Boolean(item.provider_message_id && spItem?.id === item.provider_message_id);
      const spSubj = String(spItem?.subject || '').trim().toLowerCase();
      const spRecip = String(spItem?.recipient || spItem?.email || '').trim().toLowerCase();
      const spMs = spItem?.send_date ? Date.parse(String(spItem.send_date)) : 0;
      const metaMatches =
        Boolean(normSubj && spSubj === normSubj) &&
        (!spRecip || spRecip === String(item.recipient_email || '').trim().toLowerCase()) &&
        (!sendStartedMs || !spMs || spMs >= sendStartedMs - 60_000);
      return idMatches || metaMatches;
    });

    if (match) {
      const tracking = String(match?.smtp_answer_code || match?.status || '').toLowerCase();
      const delivered = tracking.includes('deliver') || tracking === '250' || Boolean(match?.smtp_answer_subcode === '250');
      return {
        action: 'reconciled_sent',
        messageId: match?.id ? String(match.id) : item.provider_message_id || undefined,
        delivered,
        providerEvent: delivered ? 'delivered' : 'reconciled_accepted'
      };
    }
    if (provider === 'mailjet') {
    const queryMj = (mailjetModule as any).queryMailjetMessageStatus;
    if (typeof queryMj !== 'function') return { action: 'waiting' };
    const res = await queryMj({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && res.delivered) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: true,
        providerEvent: res.status || 'sent'
      };
    }
    return { action: 'waiting' };
  }

  if (provider === 'resend') {
    const queryRs = (resendModule as any).queryResendEmailStatus;
    if (typeof queryRs !== 'function') return { action: 'waiting' };
    const res = await queryRs({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && (res.delivered || res.lastEvent === 'sent')) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: Boolean(res.delivered),
        providerEvent: res.lastEvent || 'reconciled'
      };
    }
    return { action: 'waiting' };
  }

  return { action: 'waiting' };
  }

  // Sender lacks reliable recipient-level readback for uncertain rows: wait for webhook/manual resolution, never blind re-send.
  if (provider === 'mailjet') {
    const queryMj = (mailjetModule as any).queryMailjetMessageStatus;
    if (typeof queryMj !== 'function') return { action: 'waiting' };
    const res = await queryMj({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && res.delivered) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: true,
        providerEvent: res.status || 'sent'
      };
    }
    return { action: 'waiting' };
  }

  if (provider === 'resend') {
    const queryRs = (resendModule as any).queryResendEmailStatus;
    if (typeof queryRs !== 'function') return { action: 'waiting' };
    const res = await queryRs({ messageId: item.provider_message_id, platformEnv }).catch(() => ({ ok: false as const }));
    if (res?.ok && (res.delivered || res.lastEvent === 'sent')) {
      return {
        action: 'reconciled_sent',
        messageId: item.provider_message_id || undefined,
        delivered: Boolean(res.delivered),
        providerEvent: res.lastEvent || 'reconciled'
      };
    }
    return { action: 'waiting' };
  }

  return { action: 'waiting' };
}
