import { describe, expect, it } from 'vitest';
import {
  EMAIL_EVENT_ROUTES,
  assertSenderExclusivity,
  inferLegacyOutboxRouting,
  isSenderExclusiveEvent,
  resolveEmailRoute
} from '../src/lib/server/email-router';

describe('Multi-provider deterministic routing & Rule I (Sender exclusivity)', () => {
  it('routes all Scans, Pipeline, Internal Scan Chat, Staff, Tickets, Moderation & Admin events exclusively to Sender with no fallback', () => {
    const senderOnlyEvents = [
      'STAGE_READY',
      'PIPELINE_STAGE_AVAILABLE',
      'TASK_ASSIGNED',
      'STAGE_DEVOLVED',
      'DEADLINE_WARNING',
      'DEADLINE_EXTENDED',
      'TASK_REMINDER_STALE',
      'STAGE_UNCLAIMED_REMINDER',
      'QC_ISSUE',
      'REWORK',
      'SCAN_INVITE',
      'SCAN_ROLE_UPDATED',
      'APPLICATION',
      'TICKET_SCAN_APPLICATION',
      'TICKET_MODERATION',
      'TICKET_REPORT',
      'SYSTEM',
      'SYSTEM_ANNOUNCEMENT'
    ];

    for (const ev of senderOnlyEvents) {
      const route = resolveEmailRoute(ev);
      expect(route.provider).toBe('sender');
      expect(route.immutableSender).toBe(true);
      expect(route.fallbackProvider).toBeNull();
      expect(route.sendEmail).toBe(true);
      expect(isSenderExclusiveEvent(ev)).toBe(true);
      expect(() => assertSenderExclusivity(ev, 'sender')).not.toThrow();
      expect(() => assertSenderExclusivity(ev, 'brevo')).toThrow(/SENDER_EXCLUSIVITY_VIOLATION/);
      expect(() => assertSenderExclusivity(ev, 'sendpulse')).toThrow(/SENDER_EXCLUSIVITY_VIOLATION/);
    }
  });

  it('routes internal scan chat mentions to Sender and keeps public comment mentions disabled', () => {
    const internalMention = resolveEmailRoute('MENTION', { scanId: 'scan-1', entityType: 'SCAN_CHAT' });
    expect(internalMention).toMatchObject({
      provider: 'sender',
      immutableSender: true,
      fallbackProvider: null,
      sendEmail: true
    });

    const roleMention = resolveEmailRoute('ROLE_MENTION', { scanId: 'scan-1', entityType: 'CHAT' });
    expect(roleMention).toMatchObject({
      provider: 'sender',
      immutableSender: true,
      fallbackProvider: null,
      sendEmail: true
    });

    const publicCommentMention = resolveEmailRoute('MENTION', { scanId: null, entityType: 'COMMENT' });
    expect(publicCommentMention.sendEmail).toBe(false);
    expect(publicCommentMention.category).toBe('DISABLED');
  });

  it('routes authentication events (even for Staff users) to Brevo, not Sender', () => {
    for (const ev of ['AUTH_CONFIRMATION', 'AUTH_RECOVERY', 'AUTH_EMAIL_CHANGE', 'AUTH_INVITE']) {
      const route = resolveEmailRoute(ev);
      expect(route.provider).toBe('brevo');
      expect(route.immutableSender).toBe(false);
      expect(route.sendEmail).toBe(true);
      expect(isSenderExclusiveEvent(ev)).toBe(false);
    }
  });

  it('routes post-auth security alerts and external recruitment candidate notices to SendPulse', () => {
    for (const ev of [
      'ACCOUNT_EMAIL_CHANGE_NOTICE',
      'SECURITY_PASSWORD_CHANGED',
      'SECURITY_EMAIL_CHANGED',
      'SECURITY_2FA_ENABLED',
      'SECURITY_2FA_DISABLED',
      'SECURITY_RECOVERY_CODES_REGENERATED',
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

  it('keeps all reader/social activity disabled from external email', () => {
    for (const ev of [
      'NEW_CHAPTER',
      'CHAPTER_PUBLISHED',
      'BULK_CHAPTERS',
      'NEW_WORK',
      'WORK_UPDATED',
      'REPLY_COMMENT',
      'COMMENT',
      'MURAL_POST',
      'LEVEL_UP',
      'ACHIEVEMENT',
      'LIKE',
      'REACTION',
      'GENERIC'
    ]) {
      expect(EMAIL_EVENT_ROUTES[ev]).toBeDefined();
      expect(resolveEmailRoute(ev).sendEmail).toBe(false);
    }
  });

  it('infers legacy outbox rows safely without letting Scan/Staff rows escape Sender', () => {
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
        subject: '[Project Nox] Moderação de Conteúdo: Spam',
        provider: 'brevo',
        event_type: 'TICKET_MODERATION'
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
