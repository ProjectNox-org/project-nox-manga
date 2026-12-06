import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({
  env: {
    BREVO_API_KEY: 'xkeysib-unit-test',
    SENDER_API_KEY: 'jwt.unit.sender',
    SENDPULSE_API_KEY: 'sp_unit_bearer',
    BREVO_FROM_EMAIL: 'noreply@projectnox.org',
    BREVO_FROM_NAME: 'Project Nox',
    SENDER_FROM_EMAIL: 'noreply@projectnox.org',
    SENDER_FROM_NAME: 'Project Nox',
    SENDPULSE_FROM_EMAIL: 'noreply@projectnox.org',
    SENDPULSE_FROM_NAME: 'Project Nox',
    EMAIL_WEBHOOK_SECRET: 'whsec_test_secret_value'
  }
}));

import {
  clearCapturedSinkEmails,
  getCapturedSinkEmails
} from '../src/lib/server/email-guard';
import { sendSenderEmail, clearSenderHealthCache } from '../src/lib/server/providers/sender';
import { sendSendPulseEmail, clearSendPulseHealthCache, utf8ToBase64 } from '../src/lib/server/providers/sendpulse';
import { sendTransactionalEmail } from '../src/lib/server/email-service';
import { POST as webhookPost } from '../src/routes/api/webhooks/email/[provider]/+server';

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  clearCapturedSinkEmails();
  clearSenderHealthCache();
  clearSendPulseHealthCache();
  delete process.env.NOX_EMAIL_MODE;
  delete process.env.EMAIL_TRANSPORT;
  delete process.env.BREVO_TRANSPORT;
  delete process.env.EMAIL_SINK_MODE;
  delete process.env.BREVO_SINK_MODE;
  delete process.env.EMAIL_SINK_URL;
  delete process.env.BREVO_SINK_URL;
  delete process.env.EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

describe('Sender, SendPulse & Unified Email Service Guards + Adapters', () => {
  it('blocks unmocked real fetch and synthetic QA recipients across Sender and SendPulse', async () => {
    globalThis.fetch = ORIGINAL_FETCH;

    const sRuntime = await sendSenderEmail({
      toEmail: 'legit@gmail.com',
      subject: '[Scan] Etapa Pronta',
      htmlContent: '<p>OK</p>'
    });
    expect(sRuntime).toMatchObject({ success: false, status: 403, deliveryStage: 'BLOCKED', blockedReason: 'test_runtime_sender_blocked' });

    const spRuntime = await sendSendPulseEmail({
      toEmail: 'legit@gmail.com',
      subject: 'Alerta',
      htmlContent: '<p>OK</p>'
    });
    expect(spRuntime).toMatchObject({ success: false, status: 403, deliveryStage: 'BLOCKED', blockedReason: 'test_runtime_sendpulse_blocked' });

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    for (const addr of ['qa_trad@no-mail.invalid', 'qa_x@euploading.com', 'tester@local.test']) {
      const r1 = await sendSenderEmail({ toEmail: addr, subject: 'Teste', htmlContent: '<p>x</p>' });
      const r2 = await sendSendPulseEmail({ toEmail: addr, subject: 'Teste', htmlContent: '<p>x</p>' });
      expect(r1).toMatchObject({ success: false, status: 400, isPermanentFailure: true, deliveryStage: 'BLOCKED' });
      expect(r2).toMatchObject({ success: false, status: 400, isPermanentFailure: true, deliveryStage: 'BLOCKED' });
    }
    const rQaSubj = await sendSenderEmail({
      toEmail: 'real@gmail.com',
      subject: '[Scan] QA Closure P0',
      htmlContent: '<p>x</p>'
    });
    expect(rQaSubj).toMatchObject({ success: false, status: 400, deliveryStage: 'BLOCKED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('captures Sender, SendPulse & Brevo dispatches in isolated sink when NOX_EMAIL_MODE=sink', async () => {
    process.env.NOX_EMAIL_MODE = 'sink';
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const rAuth = await sendTransactionalEmail({
      eventType: 'AUTH_RECOVERY',
      toEmail: 'leitor@gmail.com',
      subject: 'Recupere o acesso à sua conta — Project Nox',
      htmlContent: '<p>Recuperar</p>',
      textContent: 'Recuperar'
    });
    const rScan = await sendTransactionalEmail({
      eventType: 'STAGE_READY',
      toEmail: 'tradutor@gmail.com',
      subject: '[Scan] Etapa Pronta',
      htmlContent: '<p>Etapa</p>',
      textContent: 'Etapa',
      scanId: 'scan-1'
    });
    const rSec = await sendTransactionalEmail({
      eventType: 'SECURITY_2FA_ENABLED',
      toEmail: 'leitor@gmail.com',
      subject: '[Project Nox] 2FA Ativada',
      htmlContent: '<p>2FA</p>',
      textContent: '2FA'
    });

    expect(rAuth).toMatchObject({ success: true, provider: 'brevo', deliveryStage: 'SINK_CAPTURED' });
    expect(rScan).toMatchObject({ success: true, provider: 'sender', deliveryStage: 'SINK_CAPTURED' });
    expect(rSec).toMatchObject({ success: true, provider: 'sendpulse', deliveryStage: 'SINK_CAPTURED' });
    expect(fetchSpy).not.toHaveBeenCalled();

    const captured = getCapturedSinkEmails();
    expect(captured.map((c) => c.provider)).toEqual(['brevo', 'sender', 'sendpulse']);
  });

  it('sends valid JSON payload to Sender v2 API and UTF-8 Base64 HTML to SendPulse SMTP API', async () => {
    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any, init: any) => {
        calls.push({ url: String(url), init });
        if (new URL(String(url)).hostname === 'api.sender.net') {
          return new Response(JSON.stringify({ data: { id: 'snd-msg-42' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ result: true, id: 'sp-msg-99' }), { status: 200 });
      })
    );

    const htmlSample = '<html><body><h1>Olá, Ação &amp; Produção — Project Nox</h1></body></html>';

    const senderRes = await sendTransactionalEmail({
      eventType: 'TICKET_MODERATION',
      toEmail: 'admin@projectnox.org',
      subject: '[Project Nox] Moderação de Conteúdo',
      htmlContent: htmlSample,
      textContent: 'Moderação'
    });
    expect(senderRes).toMatchObject({
      success: true,
      provider: 'sender',
      messageId: 'snd-msg-42',
      deliveryStage: 'PROVIDER_ACCEPTED'
    });

    const spRes = await sendTransactionalEmail({
      eventType: 'APPLICATION_RECEIVED',
      toEmail: 'candidato@gmail.com',
      subject: '[Project Nox] Inscrição recebida',
      htmlContent: htmlSample,
      textContent: 'Inscrição recebida'
    });
    expect(spRes).toMatchObject({
      success: true,
      provider: 'sendpulse',
      messageId: 'sp-msg-99',
      deliveryStage: 'PROVIDER_ACCEPTED'
    });

    expect(calls[0].url).toBe('https://api.sender.net/v2/message/send');
    const senderBody = JSON.parse(calls[0].init.body);
    expect(senderBody).toMatchObject({
      from: { email: 'noreply@projectnox.org', name: 'Project Nox' },
      to: { email: 'admin@projectnox.org' },
      html: htmlSample,
      text: 'Moderação'
    });

    expect(calls[1].url).toBe('https://api.sendpulse.com/smtp/emails');
    const spBody = JSON.parse(calls[1].init.body);
    expect(spBody.email.html).toBe(utf8ToBase64(htmlSample));
    expect(Buffer.from(spBody.email.html, 'base64').toString('utf8')).toBe(htmlSample);
    expect(spBody.email.text).toBe('Inscrição recebida');
  });

  it('NEVER falls back from Sender to Brevo/SendPulse on Sender failure, even when fallback env is enabled', async () => {
    process.env.EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK = 'true';
    const fetchMock = vi.fn(async (url: any) => {
      expect(new URL(String(url)).hostname).toBe('api.sender.net');
      return new Response(JSON.stringify({ message: 'Too Many Requests' }), {
        status: 429,
        headers: { 'retry-after': '45' }
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await sendTransactionalEmail({
      eventType: 'STAGE_READY',
      toEmail: 'staff@gmail.com',
      subject: '[Scan] Etapa Pronta',
      htmlContent: '<p>Pronta</p>',
      scanId: 'scan-1'
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({
      success: false,
      provider: 'sender',
      status: 429,
      isRateLimit: true,
      retryAfterSeconds: 45,
      fallbackUsed: false,
      deliveryStage: 'RETRYABLE'
    });
  });

  it('allows controlled fallback from SendPulse to Brevo when domain unverified and fallback enabled', async () => {
    process.env.EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK = 'true';
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any) => {
        urls.push(String(url));
        if (new URL(String(url)).hostname === 'api.sendpulse.com') {
          return new Response(JSON.stringify({ message: 'Sender domain not verified' }), { status: 422 });
        }
        return new Response(JSON.stringify({ messageId: '<brevo-fb-1>' }), { status: 201 });
      })
    );

    const res = await sendTransactionalEmail({
      eventType: 'SECURITY_2FA_ENABLED',
      toEmail: 'user@gmail.com',
      subject: '[Project Nox] 2FA Ativada',
      htmlContent: '<p>2FA</p>'
    });

    expect(urls).toEqual([
      'https://api.sendpulse.com/smtp/emails',
      'https://api.brevo.com/v3/smtp/email'
    ]);
    expect(res).toMatchObject({
      success: true,
      provider: 'brevo',
      messageId: '<brevo-fb-1>',
      fallbackUsed: true,
      deliveryStage: 'PROVIDER_ACCEPTED'
    });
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

  it('redacts PII and secrets on Sender and SendPulse errors/exceptions', async () => {
    const PII = 'sensitive-person@gmail.com';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error(`network fail to ${PII}`);
      })
    );

    const r1 = await sendSenderEmail({ toEmail: PII, subject: 's', htmlContent: 'h' });
    const r2 = await sendSendPulseEmail({ toEmail: PII, subject: 's', htmlContent: 'h' });

    const allLogs = [...warn.mock.calls, ...err.mock.calls].flat().map(String).join(' ');
    expect(JSON.stringify(r1)).not.toContain(PII);
    expect(JSON.stringify(r2)).not.toContain(PII);
    expect(allLogs).not.toContain(PII);
  });

  it('validates webhook authentication fail-closed and maps delivered events safely', async () => {
    await expect(
      webhookPost({
        params: { provider: 'sender' },
        request: new Request('https://projectnox.org/api/webhooks/email/sender', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ event: 'delivered', messageId: 'm1' })
        }),
        platform: { env: {} }
      } as any)
    ).rejects.toMatchObject({ status: 401 });

    const resp = await webhookPost({
      params: { provider: 'brevo' },
      request: new Request('https://projectnox.org/api/webhooks/email/brevo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-nox-webhook-secret': 'whsec_test_secret_value'
        },
        body: JSON.stringify({ event: 'delivered', 'message-id': '<unknown-msg>' })
      }),
      platform: { env: { EMAIL_WEBHOOK_SECRET: 'whsec_test_secret_value' } }
    } as any);
    const data = await resp.json();
    expect(data).toMatchObject({ ok: true, provider: 'brevo', received: 1 });
  });
});
