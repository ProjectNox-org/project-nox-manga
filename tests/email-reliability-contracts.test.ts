import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({
  env: {
    BREVO_API_KEY: 'xkeysib-reliability-test',
    SENDER_API_KEY: 'jwt.reliability.sender',
    SENDPULSE_API_KEY: 'sp_reliability_bearer',
    BREVO_FROM_EMAIL: 'noreply@projectnox.org',
    BREVO_FROM_NAME: 'Project Nox',
    SENDER_FROM_EMAIL: 'noreply@projectnox.org',
    SENDER_FROM_NAME: 'Project Nox',
    SENDPULSE_FROM_EMAIL: 'noreply@projectnox.org',
    SENDPULSE_FROM_NAME: 'Project Nox',
    EMAIL_WEBHOOK_SECRET: 'shared_whsec_test_123',
    SENDER_WEBHOOK_SECRET: 'sender_whsec_test_456',
    SENDPULSE_WEBHOOK_SECRET: 'sp_whsec_test_789'
  }
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  withPostgresTransaction: vi.fn(async (_env: any, fn: any) => fn({ query: mocks.executePostgresSql }))
}));

import { clearSenderHealthCache, sendSenderEmail } from '../src/lib/server/providers/sender';
import { clearSendPulseHealthCache, sendSendPulseEmail } from '../src/lib/server/providers/sendpulse';
import { clearBrevoQuotaCache } from '../src/lib/server/brevo';
import { sendTransactionalEmail } from '../src/lib/server/email-service';
import { computeOutboxRetryDisposition, verifyOutboxItemEligibility } from '../src/lib/server/email-outbox-reliability';
import { POST as webhookPost } from '../src/routes/api/webhooks/email/[provider]/+server';

const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  mocks.executePostgresSql.mockReset();
  clearSenderHealthCache();
  clearSendPulseHealthCache();
  clearBrevoQuotaCache();
  delete process.env.NOX_EMAIL_MODE;
  delete process.env.EMAIL_TRANSPORT;
  delete process.env.BREVO_TRANSPORT;
  delete process.env.EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

describe('Section 08 Email Reliability Hardening Contracts', () => {
  it('never fabricates provider messageIds and handles HTTP 200 logical rejections for Sender & SendPulse', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const host = new URL(String(url)).hostname;
        if (host === 'api.sender.net') {
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ result: false, message: 'Sender domain unverified' }), { status: 200 });
      })
    );

    const sRes = await sendSenderEmail({
      toEmail: 'staff@gmail.com',
      subject: '[Scan] Etapa',
      htmlContent: '<p>OK</p>'
    });
    expect(sRes.success).toBe(true);
    expect(sRes.messageId).toBeUndefined();
    expect(sRes.sentToNetwork).toBe(true);

    const spRes = await sendSendPulseEmail({
      toEmail: 'user@gmail.com',
      subject: '[Project Nox] Alerta',
      htmlContent: '<p>OK</p>'
    });
    expect(spRes.success).toBe(false);
    expect(spRes.isDomainUnverified).toBe(true);
    expect(spRes.isPermanentFailure).toBe(false);

    // Also verifies Sender `emailId` field extraction + logical rejection `{ success: false }`
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ success: true, emailId: 'snd-emailid-777' }), { status: 200 }))
    );
    const sIdRes = await sendSenderEmail({
      toEmail: 'staff@gmail.com',
      subject: '[Scan] Etapa',
      htmlContent: '<p>OK</p>'
    });
    expect(sIdRes.success).toBe(true);
    expect(sIdRes.messageId).toBe('snd-emailid-777');
  });

  it('never triggers cross-provider fallback after timeout or HTTP 5xx (eliminating duplicate delivery risk)', async () => {
    process.env.EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK = 'true';

    // 1. Timeout / AbortError on primary Brevo -> MUST NOT fall back to SendPulse
    const timeoutCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        timeoutCalls.push(new URL(String(url)).hostname);
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      })
    );
    const timeoutRes = await sendTransactionalEmail({
      eventType: 'AUTH_RECOVERY',
      toEmail: 'reader@gmail.com',
      subject: 'Recuperar senha',
      htmlContent: '<p>Link</p>'
    });
    expect(timeoutRes.success).toBe(false);
    expect(timeoutRes.sentToNetwork).toBe(true);
    expect(timeoutRes.failureKind).toBe('AMBIGUOUS_NETWORK_OR_5XX');
    expect(timeoutCalls).toEqual(['api.brevo.com']);

    // 2. Upstream 503 on SendPulse -> MUST NOT fall back to Brevo
    const err503Calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        err503Calls.push(new URL(String(url)).hostname);
        return new Response(JSON.stringify({ error: 'upstream error' }), { status: 503 });
      })
    );
    const err503Res = await sendTransactionalEmail({
      eventType: 'SECURITY_PASSWORD_CHANGED',
      toEmail: 'reader@gmail.com',
      subject: 'Senha alterada',
      htmlContent: '<p>Alerta</p>'
    });
    expect(err503Res.success).toBe(false);
    expect(err503Res.failureKind).toBe('AMBIGUOUS_NETWORK_OR_5XX');
    expect(err503Calls).toEqual(['api.sendpulse.com']);

    // 3. Deterministic pre-acceptance 403 domain-unverified on SendPulse -> DOES fall back cleanly to Brevo
    const fallbackCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const host = new URL(String(url)).hostname;
        fallbackCalls.push(host);
        if (host === 'api.sendpulse.com') {
          return new Response(JSON.stringify({ message: 'Sender domain is not allowed' }), { status: 403 });
        }
        return new Response(JSON.stringify({ messageId: 'brevo-fallback-id' }), { status: 201 });
      })
    );
    const preAcceptRes = await sendTransactionalEmail({
      eventType: 'SECURITY_2FA_ENABLED',
      toEmail: 'reader@gmail.com',
      subject: '2FA ativada',
      htmlContent: '<p>2FA</p>'
    });
    expect(preAcceptRes.success).toBe(true);
    expect(preAcceptRes.provider).toBe('brevo');
    expect(preAcceptRes.fallbackUsed).toBe(true);
    expect(fallbackCalls).toEqual(['api.sendpulse.com', 'api.brevo.com']);

    // 4. Guards against same-provider double call when preferredProvider === route.fallbackProvider
    const sameProvCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        sameProvCalls.push(new URL(String(url)).hostname);
        return new Response(JSON.stringify({ message: 'Too Many Requests' }), { status: 429 });
      })
    );
    await sendTransactionalEmail({
      eventType: 'AUTH_CONFIRMATION',
      toEmail: 'reader@gmail.com',
      subject: 'Confirmar',
      htmlContent: '<p>OK</p>',
      preferredProvider: 'sendpulse'
    });
    expect(sameProvCalls).toEqual(['api.sendpulse.com']);
  });

  it('never classifies SendPulse HTTP 400 validation errors containing "limit" as quota exhaustion & expires malformed timestamps', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ message: 'Subject length limit exceeded' }), { status: 400 }))
    );

    const res = await sendSendPulseEmail({
      toEmail: 'user@gmail.com',
      subject: 'S'.repeat(500),
      htmlContent: '<p>Body</p>'
    });
    expect(res.isQuotaExhausted).toBeFalsy();
    expect(res.isPermanentFailure).toBe(true);
    expect(res.failureKind).toBe('PERMANENT_4XX');

    // Malformed expiresAt fails closed
    const expRes = await sendTransactionalEmail({
      eventType: 'AUTH_RECOVERY',
      toEmail: 'user@gmail.com',
      subject: 'Recuperar',
      htmlContent: '<p>Link</p>',
      expiresAt: 'not-a-valid-date'
    });
    expect(expRes.success).toBe(false);
    expect(expRes.deliveryStage).toBe('EXPIRED');
    expect(expRes.status).toBe(410);
  });

  it('moves ambiguous post-network errors to DELIVERY_UNCERTAIN and never abandons recent 401/402/429 failures', () => {
    const uncertainDisp = computeOutboxRetryDisposition(
      {
        success: false,
        status: 500,
        sentToNetwork: true,
        failureKind: 'AMBIGUOUS_NETWORK_OR_5XX'
      },
      { attempts: 1, createdAt: new Date().toISOString() }
    );
    expect(uncertainDisp).toMatchObject({
      status: 'DELIVERY_UNCERTAIN',
      failureClass: 'DELIVERY_UNCERTAIN',
      preserveSendStartedAt: true
    });

    for (const fk of ['PRE_ACCEPTANCE_QUOTA', 'PRE_ACCEPTANCE_RATE_LIMIT', 'PRE_ACCEPTANCE_DOMAIN', 'PRE_ACCEPTANCE_AUTH'] as const) {
      const disp = computeOutboxRetryDisposition(
        {
          success: false,
          status: 402,
          sentToNetwork: true,
          failureKind: fk,
          retryAfterSeconds: 600
        },
        { attempts: 5, createdAt: new Date(Date.now() - 2 * 3600_000).toISOString() }
      );
      expect(disp.status).toBe('PENDING');
      expect(disp.deliveryStatus).toBe('DEFERRED');
      expect(disp.incrementDeferred).toBe(true);
    }

    // Past 72h recovery window, row fails cleanly while keeping failureClass for manual requeue
    const staleQuotaDisp = computeOutboxRetryDisposition(
      {
        success: false,
        status: 402,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_QUOTA',
        retryAfterSeconds: 900
      },
      { attempts: 12, createdAt: new Date(Date.now() - 80 * 3600_000).toISOString() }
    );
    expect(staleQuotaDisp.status).toBe('FAILED');
    expect(staleQuotaDisp.failureClass).toBe('QUOTA');
  });

  it('re-verifies recipient suspension, Admin RBAC, Scan membership and stage state at send time', async () => {
    // 1. Suspended recipient -> cancelled for TICKET_REPORT, exempt for ACCOUNT_STATUS_CHANGED
    mocks.executePostgresSql.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.access_roles')) {
        return { rows: [{ role: 'STAFF_SITE', suspended: true }] };
      }
      return { rows: [] };
    });
    expect(
      await verifyOutboxItemEligibility({ recipient_user_id: 'u-1' }, 'TICKET_REPORT')
    ).toEqual({ eligible: false, reason: 'recipient_suspended' });

    expect(
      await verifyOutboxItemEligibility({ recipient_user_id: 'u-1' }, 'ACCOUNT_STATUS_CHANGED')
    ).toEqual({ eligible: true });

    // 2. Demoted staffer cannot receive confidential moderation ticket from backlog
    mocks.executePostgresSql.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.access_roles')) {
        return { rows: [{ role: 'USER', suspended: false }] };
      }
      return { rows: [] };
    });
    expect(
      await verifyOutboxItemEligibility({ recipient_user_id: 'u-2' }, 'TICKET_MODERATION')
    ).toEqual({ eligible: false, reason: 'recipient_no_longer_admin_or_moderator' });

    // 3. Removed Scan member cancelled for STAGE_READY, exempt for SCAN_MEMBER_REMOVED
    mocks.executePostgresSql.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.access_roles')) {
        return { rows: [{ role: 'USER', suspended: false }] };
      }
      if (sql.includes('FROM public.scan_members')) {
        return { rows: [{ total: 3, active: false }] };
      }
      return { rows: [] };
    });
    expect(
      await verifyOutboxItemEligibility({ recipient_user_id: 'u-3', scan_id: 'scan-1' }, 'STAGE_READY')
    ).toEqual({ eligible: false, reason: 'recipient_no_longer_active_scan_member' });

    expect(
      await verifyOutboxItemEligibility({ recipient_user_id: 'u-3', scan_id: 'scan-1' }, 'SCAN_MEMBER_REMOVED')
    ).toEqual({ eligible: true });
  });

  it('authenticates webhooks via native HMAC-SHA256 signatures and enforces monotonic transitions', async () => {
    const calls: Array<{ sql: string; params: any[] }> = [];
    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[]) => {
      calls.push({ sql, params });
      return { rowCount: sql.includes('scan_email_outbox_ysql') ? 1 : 0, rows: [] };
    });

    const senderBody = JSON.stringify({ event: 'delivered', emailId: 'snd-real-999' });
    const sig = createHmac('sha256', 'sender_whsec_test_456').update(senderBody).digest('hex');

    // Invalid HMAC rejected
    const badReq = new Request('https://projectnox.org/api/webhooks/email/sender', {
      method: 'POST',
      headers: { 'x-signature': 'sha256=' + '0'.repeat(64) },
      body: senderBody
    });
    await expect(webhookPost({ params: { provider: 'sender' }, request: badReq } as any)).rejects.toMatchObject({ status: 401 });

    // Valid HMAC accepted and queries use monotonic rank guard
    const okReq = new Request('https://projectnox.org/api/webhooks/email/sender', {
      method: 'POST',
      headers: { 'x-signature': `sha256=${sig}` },
      body: senderBody
    });
    const res = await webhookPost({ params: { provider: 'sender' }, request: okReq } as any);
    const data = await res.json();
    expect(data).toEqual({ ok: true, provider: 'sender', received: 1, updated: 1 });
    expect(calls[0].params).toEqual(['snd-real-999', 'DELIVERED', 'delivered', true, 'sender', 2]);
    expect(calls[0].sql).toContain("WHEN 'DELIVERED' THEN 2");

    // Brevo webhook must NEVER match internal `item.id`, only `message-id`
    calls.length = 0;
    const brevoBody = JSON.stringify({ id: 999999, event: 'hard_bounce', 'message-id': '<msg-brevo-1>' });
    const brevoReq = new Request('https://projectnox.org/api/webhooks/email/brevo', {
      method: 'POST',
      headers: { authorization: 'Bearer shared_whsec_test_123' },
      body: brevoBody
    });
    const brevoRes = await (await webhookPost({ params: { provider: 'brevo' }, request: brevoReq } as any)).json();
    expect(brevoRes.received).toBe(1);
    expect(calls[0].params[0]).toBe('<msg-brevo-1>');
  });
});
