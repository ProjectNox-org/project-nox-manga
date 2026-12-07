import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(),
  withPostgresTransaction: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({
  env: {
    BREVO_API_KEY: 'xkeysib-quota-test',
    SENDPULSE_API_KEY: 'sp-quota-test',
    MAILJET_API_KEY: 'mj-pub-quota-test',
    MAILJET_SECRET_KEY: 'mj-sec-quota-test',
    RESEND_API_KEY: 're-quota-test',
    BREVO_FROM_EMAIL: 'noreply@projectnox.org',
    BREVO_FROM_NAME: 'Project Nox',
    SENDPULSE_FROM_EMAIL: 'noreply@projectnox.org',
    SENDPULSE_FROM_NAME: 'Project Nox',
    MAILJET_FROM_EMAIL: 'noreply@projectnox.org',
    MAILJET_FROM_NAME: 'Project Nox',
    RESEND_FROM_EMAIL: 'noreply@projectnox.org',
    RESEND_FROM_NAME: 'Project Nox',
    EMAIL_WEBHOOK_SECRET: 'shared-quota-whsec'
  }
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  withPostgresTransaction: mocks.withPostgresTransaction
}));

import {
  PROVIDER_QUOTA_POLICIES,
  checkRecipientSuppression,
  hashEmailForLedger,
  recordRecipientSuppression,
  resetInMemoryQuotaAndSuppressionState,
  tryReserveProviderQuota
} from '../src/lib/server/email-quota-control';
import { sendTransactionalEmail } from '../src/lib/server/email-service';
import { resolveEmailRoute } from '../src/lib/server/email-router';
import { reconcileOutboxItemWithProvider } from '../src/lib/server/email-outbox-reliability';
import { POST as webhookPost } from '../src/routes/api/webhooks/email/[provider]/+server';

const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  resetInMemoryQuotaAndSuppressionState();
  delete process.env.NOX_EMAIL_MODE;
  delete process.env.EMAIL_TRANSPORT;
  delete process.env.EMAIL_ALLOW_MULTI_PROVIDER_FALLBACK;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

describe('Preventive multi-provider quotas, critical reserves & concurrency', () => {
  it('enforces SendPulse 50/h limit with 10/h HIGH reserve and falls back NORMAL overflow to Mailjet', async () => {
    process.env.EMAIL_ALLOW_MULTI_PROVIDER_FALLBACK = 'true';
    const providersHit: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const host = new URL(String(url)).hostname;
        providersHit.push(host);
        return new Response(
          JSON.stringify({ id: `sp-${providersHit.length}`, Messages: [{ Status: 'success', To: [{ MessageID: 9001 }] }] }),
          { status: 200 }
        );
      })
    );

    // TASK_REMINDER_STALE is NORMAL on SendPulse (capped at 40/h to reserve 10/h for HIGH)
    for (let i = 0; i < 40; i++) {
      const r = await sendTransactionalEmail({
        eventType: 'TASK_REMINDER_STALE',
        toEmail: `member${i}@gmail.com`,
        subject: `Reminder ${i}`,
        htmlContent: '<p>OK</p>'
      });
      expect(r.success).toBe(true);
      expect(r.provider).toBe('sendpulse');
    }

    // 41st NORMAL request hits SendPulse's 40/h preventive non-critical cap -> safely falls back to Mailjet!
    const overflow = await sendTransactionalEmail({
      eventType: 'TASK_REMINDER_STALE',
      toEmail: 'member40@gmail.com',
      subject: 'Reminder 40',
      htmlContent: '<p>OK</p>'
    });
    expect(overflow.success).toBe(true);
    expect(overflow.provider).toBe('mailjet');
    expect(overflow.fallbackUsed).toBe(true);

    // Yet HIGH-priority STAGE_READY still has its reserved 10/h capacity on SendPulse!
    const highStage = await sendTransactionalEmail({
      eventType: 'STAGE_READY',
      toEmail: 'translator@gmail.com',
      subject: 'Stage Ready',
      htmlContent: '<p>Stage</p>'
    });
    expect(highStage.success).toBe(true);
    expect(highStage.provider).toBe('sendpulse');
    expect(highStage.fallbackUsed).toBe(false);
  });

  it('protects Resend 35/day & 900/month critical reserve from non-CRITICAL operational fallbacks', async () => {
    const fixedNow = new Date('2026-12-07T10:00:00.000Z');
    // Consume all 65 non-critical daily slots on Resend (spread >1s batches to avoid 10/s throttle)
    for (let i = 0; i < 65; i++) {
      const res = await tryReserveProviderQuota({
        provider: 'resend',
        category: 'STAFF_TICKETS',
        priority: 'HIGH',
        recipientEmail: `staff${i}@gmail.com`,
        now: new Date(fixedNow.getTime() + i * 150)
      });
      expect(res.allowed).toBe(true);
    }
    // 66th non-CRITICAL fallback is denied preventively
    const blockedNonCrit = await tryReserveProviderQuota({
      provider: 'resend',
      category: 'STAFF_TICKETS',
      priority: 'HIGH',
      recipientEmail: 'staff66@gmail.com',
      now: new Date(fixedNow.getTime() + 66 * 150)
    });
    expect(blockedNonCrit.allowed).toBe(false);
    expect(blockedNonCrit.reason).toBe('resend_daily_cap');

    // CRITICAL SECURITY event still has 35 reserved slots available on Resend!
    for (let i = 0; i < 35; i++) {
      const crit = await tryReserveProviderQuota({
        provider: 'resend',
        category: 'SECURITY',
        priority: 'HIGH',
        recipientEmail: `user${i}@gmail.com`,
        now: new Date(fixedNow.getTime() + (70 + i) * 150)
      });
      expect(crit.allowed).toBe(true);
    }
    // 101st daily total hits true hard daily cap
    const overHardCap = await tryReserveProviderQuota({
      provider: 'resend',
      category: 'SECURITY',
      priority: 'HIGH',
      recipientEmail: 'user36@gmail.com',
      now: new Date(fixedNow.getTime() + 110 * 150)
    });
    expect(overHardCap.allowed).toBe(false);
  });

  it('blocks new Mailjet recipients preventively at 900 stored contacts while allowing known recurring recipients', async () => {
    const fixedNow = new Date('2026-12-07T10:00:00.000Z');
    expect(PROVIDER_QUOTA_POLICIES.mailjet.storedContactsBlockNew).toBe(900);

    // Seed 900 known contacts using direct quota reservations across two simulated UTC days
    for (let i = 0; i < 900; i++) {
      const dayOffset = Math.floor(i / 150);
      const d = new Date(fixedNow.getTime() + dayOffset * 86_400_000);
      const r = await tryReserveProviderQuota({
        provider: 'mailjet',
        category: 'STAFF_TICKETS',
        priority: 'HIGH',
        recipientEmail: `team-${i}@gmail.com`,
        now: d
      });
      expect(r.allowed).toBe(true);
    }

    const day10 = new Date(fixedNow.getTime() + 10 * 86_400_000);
    // Known recipient #5 is still allowed!
    const existing = await tryReserveProviderQuota({
      provider: 'mailjet',
      category: 'STAFF_TICKETS',
      priority: 'HIGH',
      recipientEmail: 'team-5@gmail.com',
      now: day10
    });
    expect(existing.allowed).toBe(true);

    // Brand new contact #901 is blocked preventively to stay under Mailjet's 1000-contact freeze!
    const newContact = await tryReserveProviderQuota({
      provider: 'mailjet',
      category: 'STAFF_TICKETS',
      priority: 'HIGH',
      recipientEmail: 'stranger-901@gmail.com',
      now: day10
    });
    expect(newContact.allowed).toBe(false);
    expect(newContact.reason).toBe('mailjet_stored_contacts_cap');
  });

  it('prevents quota overshoot under concurrent worker burst via atomic DB reservation', async () => {
    // Atomic in-memory SQL table simulation for email_provider_quota_counters
    const sqlTable = new Map<string, number>();
    let txLock = Promise.resolve();

    mocks.withPostgresTransaction.mockImplementation(async (_env: any, cb: any) => {
      const run = txLock.then(async () => {
        const staged = new Map(sqlTable);
        const client = {
          query: async (sql: string, params: any[]) => {
            if (sql.includes('INSERT INTO public.email_provider_quota_counters')) {
              const key = `${params[0]}:${params[1]}:${params[2]}`;
              if (!staged.has(key)) staged.set(key, 0);
              return { rowCount: 1, rows: [] };
            }
            if (sql.includes('UPDATE public.email_provider_quota_counters')) {
              const key = `${params[0]}:${params[1]}:${params[2]}`;
              const cap = Number(params[3]);
              const cur = staged.get(key) ?? 0;
              if (cur < cap) {
                staged.set(key, cur + 1);
                return { rowCount: 1, rows: [{ used_count: cur + 1 }] };
              }
              return { rowCount: 0, rows: [] };
            }
            return { rowCount: 0, rows: [] };
          }
        };
        const out = await cb(client);
        for (const [k, v] of staged.entries()) sqlTable.set(k, v);
        return out;
      });
      txLock = run.then(() => undefined, () => undefined);
      return run;
    });

    const batch = await Promise.all(
      Array.from({ length: 65 }, (_, i) =>
        tryReserveProviderQuota({
          provider: 'sendpulse',
          category: 'SCAN_PIPELINE',
          priority: 'HIGH',
          recipientEmail: `scan-worker-${i}@gmail.com`,
          now: new Date('2026-12-07T14:00:00.000Z'),
          platformEnv: { USE_PERSISTENT_QUOTA_DB: true }
        })
      )
    );

    const allowedCount = batch.filter((r) => r.allowed).length;
    const deniedCount = batch.filter((r) => !r.allowed && r.reason === 'sendpulse_hourly_cap').length;
    expect(allowedCount).toBe(50);
    expect(deniedCount).toBe(15);
  });

  it('routes public Scan partnership decisions via Brevo (APPLICATION_APPROVED / APPLICATION_UPDATE), never Mailjet', () => {
    const approved = resolveEmailRoute('APPLICATION_APPROVED');
    const rejected = resolveEmailRoute('APPLICATION_UPDATE');
    expect(approved.provider).toBe('brevo');
    expect(approved.fallbackChain).not.toContain('mailjet');
    expect(rejected.provider).toBe('brevo');
    expect(rejected.fallbackChain).not.toContain('mailjet');
  });

  it('reconciles uncertain Mailjet outbox item by CustomID when messageId was lost on network timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        expect(String(url)).toContain('CustomID=email%3Aoutbox-mj-99');
        return new Response(JSON.stringify({ Data: [{ ID: 9988776655, Status: 'sent' }] }), { status: 200 });
      })
    );

    const outcome = await reconcileOutboxItemWithProvider({
      provider: 'mailjet',
      provider_message_id: null,
      idempotency_key: 'email:outbox-mj-99',
      recipient_email: 'staff@gmail.com',
      subject: '[Project Nox] Ticket'
    });
    expect(outcome).toEqual({
      action: 'reconciled_sent',
      messageId: '9988776655',
      delivered: true,
      providerEvent: 'sent'
    });
  });

  it('blocks hard-bounce/spam globally (even on mandatory mails), while allowing provider-unsubscribe mandatory fallback to Resend', async () => {
    process.env.EMAIL_ALLOW_MULTI_PROVIDER_FALLBACK = 'true';
    const sentUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        sentUrls.push(String(url));
        return new Response(JSON.stringify({ id: 're-mandatory-safe' }), { status: 200 });
      })
    );

    // 1. User unsubscribed on Brevo (via List-Unsubscribe header) -> AUTH_RECOVERY (mandatory!) MUST fall back safely to Resend
    await recordRecipientSuppression({
      recipientEmail: 'careful-user@gmail.com',
      provider: 'brevo',
      reason: 'PROVIDER_UNSUBSCRIBED',
      blocksMandatory: false,
      lastEvent: 'unsubscribed'
    });

    const authMandatory = await sendTransactionalEmail({
      eventType: 'AUTH_RECOVERY',
      toEmail: 'careful-user@gmail.com',
      subject: 'Recuperar acesso',
      htmlContent: '<p>Link</p>'
    });
    expect(authMandatory.success).toBe(true);
    expect(authMandatory.provider).toBe('resend');
    expect(authMandatory.fallbackUsed).toBe(true);
    expect(sentUrls.every((u) => new URL(u).hostname === 'api.resend.com')).toBe(true);

    // Non-mandatory APPLICATION_UPDATE respects opt-out and does NOT bypass
    const optionalRes = await sendTransactionalEmail({
      eventType: 'APPLICATION_UPDATE',
      toEmail: 'careful-user@gmail.com',
      subject: 'Status candidatura',
      htmlContent: '<p>Update</p>'
    });
    expect(optionalRes.success).toBe(false);
    expect(optionalRes.deliveryStage).toBe('BLOCKED');

    // 2. Hard bounce or spam complaint via webhook -> permanently blocks BOTH primary and fallback
    mocks.executePostgresSql.mockResolvedValue({ rowCount: 1, rows: [] });
    const whReq = new Request('https://projectnox.org/api/webhooks/email/brevo', {
      method: 'POST',
      headers: { authorization: 'Bearer shared-quota-whsec', 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'hard_bounce', 'message-id': '<bounce-1@brevo>', email: 'dead-box@gmail.com' })
    });
    const whRes = await webhookPost({ params: { provider: 'brevo' }, request: whReq } as any);
    expect(whRes.status).toBe(200);

    const sup = await checkRecipientSuppression({
      recipientEmail: 'dead-box@gmail.com',
      provider: 'brevo',
      isMandatory: true
    });
    expect(sup.suppressed).toBe(true);
    expect(sup.blocksMandatory).toBe(true);
    expect(sup.fallbackEligible).toBe(false);
    expect(hashEmailForLedger('dead-box@gmail.com')).toHaveLength(64);

    const blockedMandatory = await sendTransactionalEmail({
      eventType: 'AUTH_RECOVERY',
      toEmail: 'dead-box@gmail.com',
      subject: 'Recuperar acesso',
      htmlContent: '<p>Link</p>'
    });
    expect(blockedMandatory.success).toBe(false);
    expect(blockedMandatory.deliveryStage).toBe('BLOCKED');
    expect(blockedMandatory.isPermanentFailure).toBe(true);
    expect(blockedMandatory.sentToNetwork).toBe(false);
  });
});
