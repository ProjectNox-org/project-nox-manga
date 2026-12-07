import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({
  env: {
    BREVO_API_KEY: 'xkeysib-unit-test',
    SENDPULSE_API_KEY: 'sp_unit_bearer',
    MAILJET_API_KEY: 'mj_public_test',
    MAILJET_SECRET_KEY: 'mj_secret_test',
    RESEND_API_KEY: 're_unit_test_key',
    BREVO_FROM_EMAIL: 'noreply@projectnox.org',
    BREVO_FROM_NAME: 'Project Nox',
    SENDPULSE_FROM_EMAIL: 'noreply@projectnox.org',
    SENDPULSE_FROM_NAME: 'Project Nox',
    MAILJET_FROM_EMAIL: 'noreply@projectnox.org',
    MAILJET_FROM_NAME: 'Project Nox',
    RESEND_FROM_EMAIL: 'noreply@projectnox.org',
    RESEND_FROM_NAME: 'Project Nox',
    EMAIL_WEBHOOK_SECRET: 'whsec_test_secret_value'
  }
}));

import { clearCapturedSinkEmails, getCapturedSinkEmails } from '../src/lib/server/email-guard';
import {
  clearMailjetHealthCache,
  getMailjetAccountHealth,
  sendMailjetEmail
} from '../src/lib/server/providers/mailjet';
import {
  clearResendHealthCache,
  getResendAccountHealth,
  sendResendEmail
} from '../src/lib/server/providers/resend';
import {
  clearSendPulseHealthCache,
  sendSendPulseEmail,
  utf8ToBase64
} from '../src/lib/server/providers/sendpulse';
import { sendTransactionalEmail } from '../src/lib/server/email-service';
import { POST as webhookPost } from '../src/routes/api/webhooks/email/[provider]/+server';

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  clearCapturedSinkEmails();
  clearMailjetHealthCache();
  clearResendHealthCache();
  clearSendPulseHealthCache();
  delete process.env.NOX_EMAIL_MODE;
  delete process.env.EMAIL_TRANSPORT;
  delete process.env.BREVO_TRANSPORT;
  delete process.env.EMAIL_SINK_MODE;
  delete process.env.BREVO_SINK_MODE;
  delete process.env.EMAIL_SINK_URL;
  delete process.env.BREVO_SINK_URL;
  delete process.env.EMAIL_ALLOW_MULTI_PROVIDER_FALLBACK;
  delete process.env.EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

describe('4-Provider (Brevo, SendPulse, Mailjet, Resend) Adapters + Guards', () => {
  it('blocks unmocked real fetch and synthetic QA recipients across Mailjet, Resend, and SendPulse', async () => {
    globalThis.fetch = ORIGINAL_FETCH;

    const mjRuntime = await sendMailjetEmail({
      toEmail: 'legit@gmail.com',
      subject: '[Project Nox] Ticket',
      htmlContent: '<p>OK</p>'
    });
    expect(mjRuntime).toMatchObject({
      success: false,
      status: 403,
      deliveryStage: 'BLOCKED',
      blockedReason: 'test_runtime_mailjet_blocked'
    });

    const rsRuntime = await sendResendEmail({
      toEmail: 'legit@gmail.com',
      subject: '[Project Nox] Segurança',
      htmlContent: '<p>OK</p>'
    });
    expect(rsRuntime).toMatchObject({
      success: false,
      status: 403,
      deliveryStage: 'BLOCKED',
      blockedReason: 'test_runtime_resend_blocked'
    });

    const spRuntime = await sendSendPulseEmail({
      toEmail: 'legit@gmail.com',
      subject: 'Alerta',
      htmlContent: '<p>OK</p>'
    });
    expect(spRuntime).toMatchObject({
      success: false,
      status: 403,
      deliveryStage: 'BLOCKED',
      blockedReason: 'test_runtime_sendpulse_blocked'
    });

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    for (const addr of ['qa_trad@no-mail.invalid', 'qa_x@euploading.com', 'tester@local.test']) {
      const r1 = await sendMailjetEmail({ toEmail: addr, subject: 'Teste', htmlContent: '<p>x</p>' });
      const r2 = await sendResendEmail({ toEmail: addr, subject: 'Teste', htmlContent: '<p>x</p>' });
      const r3 = await sendSendPulseEmail({ toEmail: addr, subject: 'Teste', htmlContent: '<p>x</p>' });
      expect(r1).toMatchObject({ success: false, status: 400, isPermanentFailure: true, deliveryStage: 'BLOCKED' });
      expect(r2).toMatchObject({ success: false, status: 400, isPermanentFailure: true, deliveryStage: 'BLOCKED' });
      expect(r3).toMatchObject({ success: false, status: 400, isPermanentFailure: true, deliveryStage: 'BLOCKED' });
    }
    const rQaSubj = await sendMailjetEmail({
      toEmail: 'real@gmail.com',
      subject: '[Scan] QA Closure P0',
      htmlContent: '<p>x</p>'
    });
    expect(rQaSubj).toMatchObject({ success: false, status: 400, deliveryStage: 'BLOCKED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('captures all 4 providers in isolated sink when NOX_EMAIL_MODE=sink', async () => {
    process.env.NOX_EMAIL_MODE = 'sink';
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const rBrevo = await sendTransactionalEmail({
      eventType: 'AUTH_RECOVERY',
      toEmail: 'leitor@gmail.com',
      subject: 'Recupere o acesso',
      htmlContent: '<p>Recuperar</p>'
    });
    const rResend = await sendTransactionalEmail({
      eventType: 'SECURITY_2FA_ENABLED',
      toEmail: 'leitor@gmail.com',
      subject: '2FA Ativada',
      htmlContent: '<p>2FA</p>'
    });
    const rSp = await sendTransactionalEmail({
      eventType: 'STAGE_READY',
      toEmail: 'tradutor@gmail.com',
      subject: '[Scan] Etapa Pronta',
      htmlContent: '<p>Etapa</p>',
      scanId: 'scan-1'
    });
    const rMj = await sendTransactionalEmail({
      eventType: 'TICKET_MODERATION',
      toEmail: 'admin@projectnox.org',
      subject: '[Project Nox] Moderação',
      htmlContent: '<p>Moderação</p>'
    });

    expect(rBrevo).toMatchObject({ success: true, provider: 'brevo', deliveryStage: 'SINK_CAPTURED' });
    expect(rResend).toMatchObject({ success: true, provider: 'resend', deliveryStage: 'SINK_CAPTURED' });
    expect(rSp).toMatchObject({ success: true, provider: 'sendpulse', deliveryStage: 'SINK_CAPTURED' });
    expect(rMj).toMatchObject({ success: true, provider: 'mailjet', deliveryStage: 'SINK_CAPTURED' });
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(getCapturedSinkEmails().map((c) => c.provider)).toEqual(['brevo', 'resend', 'sendpulse', 'mailjet']);
  });

  it('disables click/open tracking on Mailjet, sets Idempotency-Key on Resend, and UTF-8 Base64 on SendPulse', async () => {
    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any, init: any) => {
        const u = String(url);
        calls.push({ url: u, init });
        if (new URL(u).hostname === 'api.mailjet.com') {
          return new Response(
            JSON.stringify({ Messages: [{ Status: 'success', To: [{ MessageID: 576460795999 }] }] }),
            { status: 200 }
          );
        }
        if (new URL(u).hostname === 'api.resend.com') {
          return new Response(JSON.stringify({ id: 're_msg_123' }), { status: 200 });
        }
        return new Response(JSON.stringify({ result: true, id: 'sp-msg-99' }), { status: 200 });
      })
    );

    const htmlSample = '<html><body><h1>Olá, Ação &amp; Produção — Project Nox</h1></body></html>';

    const mjRes = await sendTransactionalEmail({
      eventType: 'TICKET_MODERATION',
      toEmail: 'admin@projectnox.org',
      subject: '[Project Nox] Moderação de Conteúdo',
      htmlContent: htmlSample,
      textContent: 'Moderação',
      idempotencyKey: 'mod-ticket-42'
    });
    expect(mjRes).toMatchObject({
      success: true,
      provider: 'mailjet',
      messageId: '576460795999',
      deliveryStage: 'PROVIDER_ACCEPTED'
    });

    const rsRes = await sendTransactionalEmail({
      eventType: 'SECURITY_PASSWORD_CHANGED',
      toEmail: 'reader@gmail.com',
      subject: '[Project Nox] Senha alterada',
      htmlContent: htmlSample,
      textContent: 'Senha alterada',
      outboxId: 'outbox-sec-99'
    });
    expect(rsRes).toMatchObject({
      success: true,
      provider: 'resend',
      messageId: 're_msg_123',
      deliveryStage: 'PROVIDER_ACCEPTED'
    });

    const spRes = await sendTransactionalEmail({
      eventType: 'STAGE_READY',
      toEmail: 'tradutor@gmail.com',
      subject: '[Scan] Etapa Pronta',
      htmlContent: htmlSample,
      textContent: 'Etapa pronta',
      scanId: 'scan-1'
    });
    expect(spRes).toMatchObject({
      success: true,
      provider: 'sendpulse',
      messageId: 'sp-msg-99',
      deliveryStage: 'PROVIDER_ACCEPTED'
    });

    expect(calls[0].url).toBe('https://api.mailjet.com/v3.1/send');
    const mjBody = JSON.parse(calls[0].init.body);
    expect(mjBody.Messages[0]).toMatchObject({
      TrackOpens: 'disabled',
      TrackClicks: 'disabled',
      CustomID: 'mod-ticket-42',
      From: { Email: 'noreply@projectnox.org', Name: 'Project Nox' }
    });

    expect(calls[1].url).toBe('https://api.resend.com/emails');
    expect(calls[1].init.headers['Idempotency-Key']).toBe('outbox-sec-99');
    const rsBody = JSON.parse(calls[1].init.body);
    expect(rsBody.from).toBe('Project Nox <noreply@projectnox.org>');
    expect(rsBody.to).toEqual(['reader@gmail.com']);

    expect(calls[2].url).toBe('https://api.sendpulse.com/smtp/emails');
    const spBody = JSON.parse(calls[2].init.body);
    expect(spBody.email.html).toBe(utf8ToBase64(htmlSample));
  });

  it('reports Mailjet stored contact quota warnings and Resend domain verification health', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const u = String(url);
        if (u.includes('/v3/REST/dns')) {
          return new Response(
            JSON.stringify({ Data: [{ Domain: 'projectnox.org', SPFStatus: 'OK', DKIMStatus: 'OK' }] }),
            { status: 200 }
          );
        }
        if (u.includes('/v3/REST/contact')) {
          return new Response(JSON.stringify({ Total: 820 }), { status: 200 });
        }
        if (u.includes('api.resend.com/domains')) {
          return new Response(
            JSON.stringify({
              data: [
                { name: 'projectnox.org', status: 'verified', region: 'sa-east-1', capabilities: { sending: 'enabled' } }
              ]
            }),
            { status: 200, headers: { 'ratelimit-remaining': '9' } }
          );
        }
        return new Response('{}', { status: 404 });
      })
    );

    const mjHealth = await getMailjetAccountHealth({ forceRefresh: true });
    expect(mjHealth).toMatchObject({
      ok: true,
      configured: true,
      domainVerified: true,
      storedContactsCount: 820,
      storedContactsLimit: 1000,
      contactQuotaStatus: 'warning'
    });

    const rsHealth = await getResendAccountHealth({ forceRefresh: true });
    expect(rsHealth).toMatchObject({
      ok: true,
      configured: true,
      domainVerified: true,
      region: 'sa-east-1',
      rateLimitRemaining: 9
    });
  });

  it('executes chained fallback (SendPulse -> Mailjet, Resend -> Brevo) while strictly honoring category boundaries', async () => {
    process.env.EMAIL_ALLOW_MULTI_PROVIDER_FALLBACK = 'true';
    const hosts: string[] = [];

    // SendPulse 429 rate-limit on STAGE_READY -> falls back to Mailjet (NEVER Brevo)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const host = new URL(String(url)).hostname;
        hosts.push(host);
        if (host === 'api.sendpulse.com') {
          return new Response(JSON.stringify({ message: 'Too Many Requests' }), {
            status: 429,
            headers: { 'retry-after': '15' }
          });
        }
        return new Response(
          JSON.stringify({ Messages: [{ Status: 'success', To: [{ MessageID: 999001 }] }] }),
          { status: 200 }
        );
      })
    );

    const scanRes = await sendTransactionalEmail({
      eventType: 'STAGE_READY',
      toEmail: 'tradutor@gmail.com',
      subject: '[Scan] Etapa Pronta',
      htmlContent: '<p>Etapa</p>',
      scanId: 'scan-1'
    });
    expect(hosts).toEqual(['api.sendpulse.com', 'api.mailjet.com']);
    expect(scanRes).toMatchObject({ success: true, provider: 'mailjet', fallbackUsed: true });

    // Resend 429 daily_quota_exceeded -> Brevo 402 quota -> SendPulse succeeds!
    const secHosts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        const host = new URL(String(url)).hostname;
        secHosts.push(host);
        if (host === 'api.resend.com') {
          return new Response(JSON.stringify({ name: 'daily_quota_exceeded', message: 'Daily quota exceeded' }), {
            status: 429
          });
        }
        if (host === 'api.brevo.com') {
          return new Response(JSON.stringify({ message: 'No credits left' }), { status: 402 });
        }
        return new Response(JSON.stringify({ result: true, id: 'sp-sec-fallback' }), { status: 200 });
      })
    );

    const secRes = await sendTransactionalEmail({
      eventType: 'SECURITY_2FA_ENABLED',
      toEmail: 'reader@gmail.com',
      subject: '[Project Nox] 2FA Ativada',
      htmlContent: '<p>2FA</p>'
    });
    expect(secHosts).toEqual(['api.resend.com', 'api.brevo.com', 'api.sendpulse.com']);
    expect(secRes).toMatchObject({ success: true, provider: 'sendpulse', fallbackUsed: true });
  });

  it('skips sending expired recovery/confirmation tokens (EXPIRED)', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const res = await sendTransactionalEmail({
      eventType: 'AUTH_RECOVERY',
      toEmail: 'user@gmail.com',
      subject: 'Recupere o acesso',
      htmlContent: '<p>Link</p>',
      expiresAt: Date.now() - 10_000
    });

    expect(res).toMatchObject({
      success: false,
      status: 410,
      isPermanentFailure: true,
      blockedReason: 'expired_token',
      deliveryStage: 'EXPIRED'
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('validates Mailjet Basic Auth webhook and rejects unauthenticated probes', async () => {
    await expect(
      webhookPost({
        params: { provider: 'mailjet' },
        request: new Request('https://projectnox.org/api/webhooks/email/mailjet', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'sent', MessageID: 12345 })
        }),
        platform: { env: {} }
      } as any)
    ).rejects.toMatchObject({ status: 401 });

    const basic = Buffer.from('nox:whsec_test_secret_value', 'utf8').toString('base64');
    const resp = await webhookPost({
      params: { provider: 'mailjet' },
      request: new Request('https://projectnox.org/api/webhooks/email/mailjet', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Basic ${basic}`
        },
        body: JSON.stringify({ event: 'sent', MessageID: '576460795274061002' })
      }),
      platform: { env: { EMAIL_WEBHOOK_SECRET: 'whsec_test_secret_value' } }
    } as any);
    expect(await resp.json()).toMatchObject({ ok: true, provider: 'mailjet', received: 1 });
  });
});
