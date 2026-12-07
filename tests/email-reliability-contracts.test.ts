import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn()
}));

vi.mock('$env/dynamic/private', () => ({
  env: {
    BREVO_API_KEY: 'xkeysib-reliability-test',
    SENDPULSE_API_KEY: 'sp_reliability_bearer',
    MAILJET_API_KEY: 'mj_rel_public',
    MAILJET_SECRET_KEY: 'mj_rel_secret',
    RESEND_API_KEY: 're_reliability_key',
    BREVO_FROM_EMAIL: 'noreply@projectnox.org',
    BREVO_FROM_NAME: 'Project Nox',
    SENDPULSE_FROM_EMAIL: 'noreply@projectnox.org',
    SENDPULSE_FROM_NAME: 'Project Nox',
    MAILJET_FROM_EMAIL: 'noreply@projectnox.org',
    MAILJET_FROM_NAME: 'Project Nox',
    RESEND_FROM_EMAIL: 'noreply@projectnox.org',
    RESEND_FROM_NAME: 'Project Nox',
    EMAIL_WEBHOOK_SECRET: 'shared_whsec_test_123',
    RESEND_WEBHOOK_SECRET: `whsec_${Buffer.from('resend_svix_test_key_32bytes_min', 'utf8').toString('base64')}`,
    SENDPULSE_WEBHOOK_SECRET: 'sp_whsec_test_789'
  }
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  withPostgresTransaction: vi.fn(async (_env: any, fn: any) => fn({ query: mocks.executePostgresSql }))
}));

import { clearMailjetHealthCache, sendMailjetEmail } from '../src/lib/server/providers/mailjet';
import { clearResendHealthCache, sendResendEmail } from '../src/lib/server/providers/resend';
import { clearSendPulseHealthCache, sendSendPulseEmail } from '../src/lib/server/providers/sendpulse';
import { clearBrevoQuotaCache } from '../src/lib/server/brevo';
import { sendTransactionalEmail } from '../src/lib/server/email-service';
import { computeOutboxRetryDisposition, verifyOutboxItemEligibility } from '../src/lib/server/email-outbox-reliability';
import { POST as webhookPost } from '../src/routes/api/webhooks/email/[provider]/+server';

const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  mocks.executePostgresSql.mockReset();
  clearMailjetHealthCache();
  clearResendHealthCache();
  clearSendPulseHealthCache();
  clearBrevoQuotaCache();
  delete process.env.NOX_EMAIL_MODE;
  delete process.env.EMAIL_TRANSPORT;
  delete process.env.BREVO_TRANSPORT;
  delete process.env.EMAIL_ALLOW_MULTI_PROVIDER_FALLBACK;
  delete process.env.EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

describe('Section 08 Email Reliability Hardening Contracts', () => {
  it('never fabricates provider messageIds and handles HTTP 200 logical rejections for Mailjet & SendPulse', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const host = new URL(String(url)).hostname;
        if (host === 'api.mailjet.com') {
          return new Response(JSON.stringify({ Messages: [{ Status: 'success', To: [{}] }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ result: false, message: 'Sender domain unverified' }), { status: 200 });
      })
    );

    const mRes = await sendMailjetEmail({
      toEmail: 'staff@gmail.com',
      subject: '[Project Nox] Ticket',
      htmlContent: '<p>OK</p>'
    });
    expect(mRes.success).toBe(true);
    expect(mRes.messageId).toBeUndefined();
    expect(mRes.sentToNetwork).toBe(true);

    const spRes = await sendSendPulseEmail({
      toEmail: 'user@gmail.com',
      subject: '[Project Nox] Alerta',
      htmlContent: '<p>OK</p>'
    });
    expect(spRes.success).toBe(false);
    expect(spRes.isDomainUnverified).toBe(true);
    expect(spRes.isPermanentFailure).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ id: 're_id_777' }), { status: 200 }))
    );
    const rsIdRes = await sendResendEmail({
      toEmail: 'staff@gmail.com',
      subject: '[Project Nox] Segurança',
      htmlContent: '<p>OK</p>'
    });
    expect(rsIdRes.success).toBe(true);
    expect(rsIdRes.messageId).toBe('re_id_777');
  });

  it('never triggers cross-provider fallback after timeout or HTTP 5xx (eliminating duplicate delivery risk)', async () => {
    process.env.EMAIL_ALLOW_MULTI_PROVIDER_FALLBACK = 'true';

    // 1. Timeout / AbortError on primary Brevo -> MUST NOT fall back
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

    // 2. Upstream 503 on Resend -> MUST NOT fall back to Brevo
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
    expect(err503Calls).toEqual(['api.resend.com']);

    // 3. Deterministic pre-acceptance 403 domain-unverified on Resend -> DOES fall back cleanly to Brevo
    const fallbackCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const host = new URL(String(url)).hostname;
        fallbackCalls.push(host);
        if (host === 'api.resend.com') {
          return new Response(JSON.stringify({ message: 'Domain not verified' }), { status: 403 });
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
    expect(fallbackCalls).toEqual(['api.resend.com', 'api.brevo.com']);

    // 4. Guards against duplicate tries when preferredProvider === route.fallbackProvider
    const sameProvCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        sameProvCalls.push(new URL(String(url)).hostname);
        return new Response(JSON.stringify({ message: 'Too Many Requests' }), { status: 429 });
      })
    );
    await sendTransactionalEmail({
      eventType: 'STAGE_READY',
      toEmail: 'tradutor@gmail.com',
      subject: '[Scan] Etapa',
      htmlContent: '<p>OK</p>',
      scanId: 'scan-1',
      preferredProvider: 'mailjet'
    });
    expect(sameProvCalls).toEqual(['api.mailjet.com', 'api.mailjet.com'].slice(0, 1));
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

  it('authenticates Resend Svix webhooks via HMAC-SHA256 v1 and enforces monotonic transitions', async () => {
    const calls: Array<{ sql: string; params: any[] }> = [];
    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[]) => {
      calls.push({ sql, params });
      return { rowCount: sql.includes('scan_email_outbox_ysql') ? 1 : 0, rows: [] };
    });

    const resendBody = JSON.stringify({ type: 'email.delivered', data: { email_id: 're-real-999' } });
    const rawKey = Buffer.from('resend_svix_test_key_32bytes_min', 'utf8');
    const svixId = 'msg_svix_test_1';
    const svixTs = String(Math.floor(Date.now() / 1000));
    const sigB64 = createHmac('sha256', rawKey).update(`${svixId}.${svixTs}.${resendBody}`).digest('base64');

    // Invalid Svix signature rejected
    const badReq = new Request('https://projectnox.org/api/webhooks/email/resend', {
      method: 'POST',
      headers: {
        'svix-id': svixId,
        'svix-timestamp': svixTs,
        'svix-signature': 'v1,aW52YWxpZHNpZw=='
      },
      body: resendBody
    });
    await expect(webhookPost({ params: { provider: 'resend' }, request: badReq } as any)).rejects.toMatchObject({ status: 401 });

    // Valid Svix signature accepted and queries use monotonic rank guard
    const okReq = new Request('https://projectnox.org/api/webhooks/email/resend', {
      method: 'POST',
      headers: {
        'svix-id': svixId,
        'svix-timestamp': svixTs,
        'svix-signature': `v1,${sigB64}`
      },
      body: resendBody
    });
    const res = await webhookPost({ params: { provider: 'resend' }, request: okReq } as any);
    const data = await res.json();
    expect(data).toEqual({ ok: true, provider: 'resend', received: 1, updated: 1 });
    expect(calls[0].params).toEqual(['re-real-999', 'DELIVERED', 'email.delivered', true, 'resend', 2]);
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
