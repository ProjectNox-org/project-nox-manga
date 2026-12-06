import { describe, expect, it } from 'vitest';
import {
  EMAIL_EVENT_ROUTES,
  assertSenderExclusivity,
  inferLegacyOutboxRouting,
  isSenderExclusiveEvent,
  resolveEmailRoute
} from '../src/lib/server/email-router';

describe('Multi-provider definitive catalog (N=38 active, 14 disabled) & Rule I', () => {
  it('routes all 25 active Sender types exclusively to Sender with no fallback', () => {
    const senderStaticTypes = [
      'STAGE_READY',
      'STAGE_DEVOLVED',
      'SCAN_CHAPTER_PUBLISHED',
      'TASK_ASSIGNED',
      'DEADLINE_WARNING',
      'DEADLINE_EXTENDED',
      'TASK_REMINDER_STALE',
      'STAGE_UNCLAIMED_REMINDER',
      'QC_ISSUE',
      'APPLICATION',
      'SCAN_INVITE',
      'SCAN_ROLE_UPDATED',
      'SCAN_MEMBER_REMOVED',
      'SCAN_OWNERSHIP_TRANSFER',
      'MURAL_POST',
      'STAFF_ROLE_UPDATED',
      'TICKET_SCAN_APPLICATION',
      'TICKET_MODERATION',
      'TICKET_REPORT',
      'TICKET_WORK_REQUEST',
      'TICKET_ASSIGNED',
      'SYSTEM',
      'SYSTEM_ANNOUNCEMENT'
    ];

    for (const ev of senderStaticTypes) {
      const route = resolveEmailRoute(ev, ev === 'MURAL_POST' ? { scanId: 'scan-1', entityType: 'SCAN_MURAL' } : undefined);
      expect(route.provider).toBe('sender');
      expect(route.immutableSender).toBe(true);
      expect(route.fallbackProvider).toBeNull();
      expect(route.sendEmail).toBe(true);
      expect(isSenderExclusiveEvent(ev)).toBe(true);
      expect(() => assertSenderExclusivity(ev, 'sender')).not.toThrow();
      expect(() => assertSenderExclusivity(ev, 'brevo')).toThrow(/SENDER_EXCLUSIVITY_VIOLATION/);
      expect(() => assertSenderExclusivity(ev, 'sendpulse')).toThrow(/SENDER_EXCLUSIVITY_VIOLATION/);
    }

    const internalMention = resolveEmailRoute('MENTION', { scanId: 'scan-1', entityType: 'SCAN_CHAT' });
    const internalMuralMention = resolveEmailRoute('MENTION', { scanId: 'scan-1', entityType: 'MURAL' });
    const roleMention = resolveEmailRoute('ROLE_MENTION', { scanId: 'scan-1', entityType: 'CHAT' });
    for (const r of [internalMention, internalMuralMention, roleMention]) {
      expect(r.provider).toBe('sender');
      expect(r.immutableSender).toBe(true);
      expect(r.fallbackProvider).toBeNull();
      expect(r.sendEmail).toBe(true);
    }

    // Fail-closed when public comment or missing internal scanId
    expect(resolveEmailRoute('MENTION', { scanId: null, entityType: 'COMMENT' }).sendEmail).toBe(false);
    expect(resolveEmailRoute('MENTION').sendEmail).toBe(false);
    expect(resolveEmailRoute('ROLE_MENTION').sendEmail).toBe(false);
    expect(resolveEmailRoute('MURAL_POST', { scanId: null, entityType: 'COMMENT' }).sendEmail).toBe(false);
  });

  it('routes all 3 Auth types (even for Staff users) to Brevo, not Sender', () => {
    for (const ev of ['AUTH_CONFIRMATION', 'AUTH_RECOVERY', 'AUTH_EMAIL_CHANGE']) {
      const route = resolveEmailRoute(ev);
      expect(route.provider).toBe('brevo');
      expect(route.immutableSender).toBe(false);
      expect(route.sendEmail).toBe(true);
      expect(isSenderExclusiveEvent(ev)).toBe(false);
    }
  });

  it('routes all 10 post-auth Security & External Recruitment types to SendPulse', () => {
    for (const ev of [
      'ACCOUNT_EMAIL_CHANGE_NOTICE',
      'SECURITY_PASSWORD_CHANGED',
      'SECURITY_2FA_ENABLED',
      'SECURITY_2FA_DISABLED',
      'SECURITY_RECOVERY_CODES_REGENERATED',
      'ACCOUNT_STATUS_CHANGED',
      'SECURITY_SESSIONS_REVOKED',
      'APPLICATION_RECEIVED',
      'APPLICATION_APPROVED',
      'APPLICATION_UPDATE'
    ]) {
      const route = resolveEmailRoute(ev);
      expect(route.provider).toBe('sendpulse');
      expect(route.immutableSender).toBe(false);
      expect(route.sendEmail).toBe(true);
      expect(isSenderExclusiveEvent(ev)).toBe(false);
    }
  });

  it('keeps all 14 reader/social/dedup types permanently disabled from external email', () => {
    const disabled14 = [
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
      'SECURITY_EMAIL_CHANGED'
    ];
    expect(disabled14).toHaveLength(14);
    for (const ev of disabled14) {
      expect(EMAIL_EVENT_ROUTES[ev]).toBeDefined();
      expect(resolveEmailRoute(ev).sendEmail).toBe(false);
      expect(resolveEmailRoute(ev).category).toBe('DISABLED');
    }
  });

  it('blocks unknown, retired, and unclassified events by default while preserving consolidated legacy aliases', () => {
    for (const unknownEv of ['UNKNOWN_EVENT', 'AUTH_INVITE', 'PIPELINE_STAGE_AVAILABLE', 'REWORK', 'BRAND_NEW_UNMAPPED', '']) {
      const route = resolveEmailRoute(unknownEv);
      expect(route.sendEmail).toBe(false);
      expect(route.category).toBe('DISABLED');
    }

    // Legacy outbox rows preserve consolidated aliases and Rule I Sender exclusivity
    expect(
      inferLegacyOutboxRouting({ scan_id: 'scan-uuid', event_type: 'PIPELINE_STAGE_AVAILABLE' })
    ).toMatchObject({ provider: 'sender', eventType: 'STAGE_READY', immutableSender: true });

    expect(
      inferLegacyOutboxRouting({ scan_id: 'scan-uuid', event_type: 'REWORK' })
    ).toMatchObject({ provider: 'sender', eventType: 'STAGE_DEVOLVED', immutableSender: true });

    expect(
      inferLegacyOutboxRouting({ scan_id: null, subject: 'Random unknown row', provider: null, event_type: null })
    ).toMatchObject({ eventType: 'UNKNOWN_LEGACY_OUTBOX', immutableSender: false });
    expect(resolveEmailRoute('UNKNOWN_LEGACY_OUTBOX').sendEmail).toBe(false);

    expect(
      inferLegacyOutboxRouting({
        scan_id: 'scan-uuid',
        subject: '[Scan] Etapa Pronta para Produção',
        provider: null,
        event_type: null
      })
    ).toMatchObject({ provider: 'sender', immutableSender: true });

    expect(
      inferLegacyOutboxRouting({
        scan_id: null,
        subject: '[Project Nox] Autenticação em Duas Etapas (2FA) Ativada',
        provider: null,
        event_type: null
      })
    ).toMatchObject({ provider: 'sendpulse', immutableSender: false });
  });
});
