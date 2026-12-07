import { describe, expect, it } from 'vitest';
import {
  EMAIL_EVENT_ROUTES,
  assertProviderPolicyBoundary,
  inferLegacyOutboxRouting,
  isProviderAllowedForCategory,
  resolveEmailRoute
} from '../src/lib/server/email-router';

describe('4-provider definitive catalog (N=36 active, 16 disabled) & hard boundary policies', () => {
  it('routes all 6 public Auth & External Recruitment types to Brevo with Resend/SendPulse fallback', () => {
    for (const ev of [
      'AUTH_CONFIRMATION',
      'AUTH_RECOVERY',
      'AUTH_EMAIL_CHANGE',
      'APPLICATION_RECEIVED',
      'APPLICATION_APPROVED',
      'APPLICATION_UPDATE'
    ]) {
      const route = resolveEmailRoute(ev);
      expect(route.provider).toBe('brevo');
      expect(route.sendEmail).toBe(true);
      expect(route.fallbackChain).toEqual(['resend', 'sendpulse']);
      expect(() => assertProviderPolicyBoundary(ev, 'brevo')).not.toThrow();
      expect(() => assertProviderPolicyBoundary(ev, 'resend')).not.toThrow();
      expect(() => assertProviderPolicyBoundary(ev, 'sendpulse')).not.toThrow();
      // Hard boundary: Mailjet (1,000-contact limit) must NEVER receive public unbounded traffic
      expect(() => assertProviderPolicyBoundary(ev, 'mailjet')).toThrow(/PROVIDER_POLICY_BOUNDARY_VIOLATION/);
    }
  });

  it('routes all 7 critical account security types to Resend (sa-east-1, native idempotency) with Brevo/SendPulse fallback', () => {
    for (const ev of [
      'ACCOUNT_EMAIL_CHANGE_NOTICE',
      'SECURITY_PASSWORD_CHANGED',
      'SECURITY_2FA_ENABLED',
      'SECURITY_2FA_DISABLED',
      'SECURITY_RECOVERY_CODES_REGENERATED',
      'ACCOUNT_STATUS_CHANGED',
      'SECURITY_SESSIONS_REVOKED'
    ]) {
      const route = resolveEmailRoute(ev);
      expect(route.provider).toBe('resend');
      expect(route.sendEmail).toBe(true);
      expect(route.fallbackChain).toEqual(['brevo', 'sendpulse']);
      expect(isProviderAllowedForCategory(route.category, 'mailjet')).toBe(false);
    }
  });

  it('routes high-frequency Scan Pipeline & Chat mention events (9 active) to SendPulse with Mailjet fallback', () => {
    for (const ev of [
      'STAGE_READY',
      'STAGE_DEVOLVED',
      'TASK_ASSIGNED',
      'DEADLINE_WARNING',
      'TASK_REMINDER_STALE',
      'STAGE_UNCLAIMED_REMINDER',
      'QC_ISSUE'
    ]) {
      const route = resolveEmailRoute(ev, { scanId: 'scan-1' });
      expect(route.provider).toBe('sendpulse');
      expect(route.sendEmail).toBe(true);
      expect(route.fallbackChain).toEqual(['mailjet']);
      // Hard boundary: operational Scan events never consume Brevo public auth pool
      expect(() => assertProviderPolicyBoundary(ev, 'brevo')).toThrow(/PROVIDER_POLICY_BOUNDARY_VIOLATION/);
    }

    const internalMention = resolveEmailRoute('MENTION', { scanId: 'scan-1', entityType: 'SCAN_CHAT' });
    const internalMuralMention = resolveEmailRoute('MENTION', { scanId: 'scan-1', entityType: 'MURAL' });
    const roleMention = resolveEmailRoute('ROLE_MENTION', { scanId: 'scan-1', entityType: 'CHAT' });
    for (const r of [internalMention, internalMuralMention, roleMention]) {
      expect(r.provider).toBe('sendpulse');
      expect(r.fallbackChain).toEqual(['mailjet']);
      expect(r.sendEmail).toBe(true);
    }

    // Fail-closed when public comment or missing internal scanId
    expect(resolveEmailRoute('MENTION', { scanId: null, entityType: 'COMMENT' }).sendEmail).toBe(false);
    expect(resolveEmailRoute('MENTION').sendEmail).toBe(false);
    expect(resolveEmailRoute('ROLE_MENTION').sendEmail).toBe(false);
    expect(resolveEmailRoute('MURAL_POST', { scanId: null, entityType: 'COMMENT' }).sendEmail).toBe(false);
  });

  it('routes all 14 recurring Staff, Tickets, Moderation & Scan-Management events to Mailjet with SendPulse/Resend fallback', () => {
    const mailjetTypes = [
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
    expect(mailjetTypes).toHaveLength(14);

    for (const ev of mailjetTypes) {
      const route = resolveEmailRoute(ev, ev === 'MURAL_POST' ? { scanId: 'scan-1', entityType: 'SCAN_MURAL' } : undefined);
      expect(route.provider).toBe('mailjet');
      expect(route.sendEmail).toBe(true);
      expect(route.fallbackChain[0]).toBe('sendpulse');
      expect(() => assertProviderPolicyBoundary(ev, 'brevo', { scanId: 'scan-1', entityType: 'SCAN_MURAL' })).toThrow(
        /PROVIDER_POLICY_BOUNDARY_VIOLATION/
      );
    }
  });

  it('keeps all 16 reader/social/low-value notification types permanently in-app only', () => {
    const disabled16 = [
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
    ];
    expect(disabled16).toHaveLength(16);
    for (const ev of disabled16) {
      expect(EMAIL_EVENT_ROUTES[ev]).toBeDefined();
      expect(resolveEmailRoute(ev).sendEmail).toBe(false);
      expect(resolveEmailRoute(ev).category).toBe('DISABLED');
    }
  });

  it('blocks unknown/retired events by default and remaps legacy outbox rows off deprecated providers', () => {
    for (const unknownEv of ['UNKNOWN_EVENT', 'AUTH_INVITE', 'PIPELINE_STAGE_AVAILABLE', 'REWORK', 'BRAND_NEW_UNMAPPED', '']) {
      const route = resolveEmailRoute(unknownEv);
      expect(route.sendEmail).toBe(false);
      expect(route.category).toBe('DISABLED');
    }

    expect(
      inferLegacyOutboxRouting({ scan_id: 'scan-uuid', event_type: 'PIPELINE_STAGE_AVAILABLE', provider: 'sender' })
    ).toMatchObject({ provider: 'sendpulse', eventType: 'STAGE_READY' });

    expect(
      inferLegacyOutboxRouting({ scan_id: 'scan-uuid', event_type: 'REWORK', provider: 'sender' })
    ).toMatchObject({ provider: 'sendpulse', eventType: 'STAGE_DEVOLVED' });

    expect(
      inferLegacyOutboxRouting({ scan_id: null, subject: 'Random unknown row', provider: null, event_type: null })
    ).toMatchObject({ eventType: 'UNKNOWN_LEGACY_OUTBOX' });
    expect(resolveEmailRoute('UNKNOWN_LEGACY_OUTBOX').sendEmail).toBe(false);

    expect(
      inferLegacyOutboxRouting({
        scan_id: 'scan-uuid',
        subject: '[Scan] Etapa Pronta para Produção',
        provider: 'sender',
        event_type: null
      })
    ).toMatchObject({ provider: 'sendpulse', eventType: 'LEGACY_SCAN_OR_STAFF' });

    expect(
      inferLegacyOutboxRouting({
        scan_id: null,
        subject: '[Project Nox] Autenticação em Duas Etapas (2FA) Ativada',
        provider: null,
        event_type: null
      })
    ).toMatchObject({ provider: 'resend' });
  });
});
