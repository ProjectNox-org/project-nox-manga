import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({
  env: {
    BREVO_API_KEY: 'xkeysib-simulated-unit-key',
    BREVO_FROM_EMAIL: 'noreply@projectnox.org',
    BREVO_FROM_NAME: 'Project Nox'
  }
}));

import {
  clearBrevoQuotaCache,
  getBrevoAccountQuota,
  sendBrevoEmail
} from '../src/lib/server/brevo';
import {
  clearCapturedSinkEmails,
  getCapturedSinkEmails,
  isExampleReservedDomain,
  isTestOrSyntheticPayload,
  isUnroutableTestDomain
} from '../src/lib/server/brevo-guard';

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  clearCapturedSinkEmails();
  clearBrevoQuotaCache();
  delete process.env.BREVO_TRANSPORT;
  delete process.env.BREVO_SINK_MODE;
  delete process.env.NOX_EMAIL_MODE;
  delete process.env.BREVO_SINK_URL;
  delete process.env.BREVO_SINK_CAPTURE;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

describe('Brevo Zero-Test-Leak Guards & Sink Isolation', () => {
  it('blocks RFC 2606 / unroutable synthetic domains before network even if fetch is mocked', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ messageId: '<should-not-happen>' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchSpy);

    for (const addr of [
      'qa_trad@no-mail.invalid',
      'qa_user@nox.invalid',
      'user@local.test',
      'member@qa.local',
      'qa_owner_mx8d8szr_bfed@euploading.com'
    ]) {
      expect(isUnroutableTestDomain(addr)).toBe(true);
      const res = await sendBrevoEmail({
        toEmail: addr,
        subject: '[Scan] Etapa Pronta para Produção',
        htmlContent: '<p>Test</p>'
      });
      expect(res.success).toBe(false);
      expect(res.isPermanentFailure).toBe(true);
      expect(res.blockedReason).toBe('synthetic_or_test_recipient_blocked');
      expect(res.deliveryStage).toBe('BLOCKED');
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('blocks synthetic QA subjects, explicit test tags and X-Nox-Test-Email headers even on real domains', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const r1 = await sendBrevoEmail({
      toEmail: 'realuser@gmail.com',
      subject: '[Scan] Etapa Pronta para Produção: QA Closure P0 mx7ra1ad',
      htmlContent: '<p>QA</p>'
    });
    const r2 = await sendBrevoEmail({
      toEmail: 'realuser@gmail.com',
      subject: 'Notificação normal',
      htmlContent: '<p>QA</p>',
      tags: ['nox', 'qa']
    });
    const r3 = await sendBrevoEmail({
      toEmail: 'realuser@gmail.com',
      subject: 'Notificação normal',
      htmlContent: '<p>QA</p>',
      customHeaders: { 'X-Nox-Test-Email': '1' }
    });

    for (const res of [r1, r2, r3]) {
      expect(res.success).toBe(false);
      expect(res.isPermanentFailure).toBe(true);
      expect(res.deliveryStage).toBe('BLOCKED');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not block legitimate domains (gmail, outlook, passfwd, euploading real user) on real flows', () => {
    for (const addr of [
      'leitor@gmail.com',
      'membro@outlook.com',
      'cadastro@passfwd.com',
      'editor.real@euploading.com'
    ]) {
      expect(isUnroutableTestDomain(addr)).toBe(false);
      expect(isExampleReservedDomain(addr)).toBe(false);
      expect(
        isTestOrSyntheticPayload({
          toEmail: addr,
          subject: 'Recupere o acesso à sua conta — Project Nox',
          tags: ['password-recovery']
        })
      ).toBe(false);
    }
  });

  it('captures simulated emails in local sink when BREVO_TRANSPORT=sink without calling Brevo', async () => {
    process.env.BREVO_TRANSPORT = 'sink';
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const res = await sendBrevoEmail({
      toEmail: 'qa_trad@no-mail.invalid',
      toName: 'Tradutor QA',
      subject: '[Scan] Etapa Pronta para Produção: Tradução',
      htmlContent: '<p>Capítulo pronto</p>',
      textContent: 'Capítulo pronto',
      tags: ['nox', 'scan', 'high'],
      customHeaders: { 'X-Nox-Outbox-Id': 'outbox-1' }
    });

    expect(res.success).toBe(true);
    expect(res.status).toBe(201);
    expect(res.deliveryStage).toBe('SINK_CAPTURED');
    expect(res.messageId).toMatch(/^local-sink-/);
    expect(fetchSpy).not.toHaveBeenCalled();

    const captured = getCapturedSinkEmails();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      toEmail: 'qa_trad@no-mail.invalid',
      subject: '[Scan] Etapa Pronta para Produção: Tradução',
      textContent: 'Capítulo pronto',
      tags: ['nox', 'scan', 'high']
    });
  });

  it('blocks unmocked real fetch in automated test runtime', async () => {
    // Restore real unmocked fetch reference inside Vitest runtime
    globalThis.fetch = ORIGINAL_FETCH;
    const res = await sendBrevoEmail({
      toEmail: 'legit@gmail.com',
      subject: 'Recupere o acesso à sua conta — Project Nox',
      htmlContent: '<p>Link</p>',
      tags: ['password-recovery']
    });

    expect(res.success).toBe(false);
    expect(res.status).toBe(403);
    expect(res.blockedReason).toBe('test_runtime_brevo_blocked');
    expect(res.deliveryStage).toBe('BLOCKED');
  });

  it('distinguishes HTTP 201 provider acceptance from delivery and treats HTTP 402 quota exhaustion as retryable', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ messageId: '<20261205.111@smtp-relay.mailin.fr>' }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'not_enough_credits', message: 'insufficient credits' }), { status: 402 }));
    vi.stubGlobal('fetch', fetchMock);

    const accepted = await sendBrevoEmail({
      toEmail: 'real@gmail.com',
      subject: 'Confirme sua conta — Project Nox',
      htmlContent: '<p>Confirmar</p>',
      tags: ['email-confirmation']
    });
    expect(accepted).toMatchObject({
      success: true,
      status: 201,
      messageId: '<20261205.111@smtp-relay.mailin.fr>',
      deliveryStage: 'PROVIDER_ACCEPTED'
    });

    const quotaExhausted = await sendBrevoEmail({
      toEmail: 'real@gmail.com',
      subject: 'Recupere o acesso à sua conta — Project Nox',
      htmlContent: '<p>Recuperar</p>',
      tags: ['password-recovery']
    });
    expect(quotaExhausted).toMatchObject({
      success: false,
      status: 402,
      isRateLimit: true,
      isQuotaExhausted: true,
      isPermanentFailure: false,
      deliveryStage: 'RETRYABLE'
    });
    expect(quotaExhausted.retryAfterSeconds).toBeGreaterThanOrEqual(900);
    expect(quotaExhausted.retryAfterSeconds).toBeLessThanOrEqual(86400);
  });

  it('reads and caches Brevo account quota without exposing credentials', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          plan: [{ type: 'free', credits: 245, creditsType: 'sendLimit' }]
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const snap1 = await getBrevoAccountQuota({ forceRefresh: true });
    const snap2 = await getBrevoAccountQuota();

    expect(snap1).toMatchObject({
      ok: true,
      credits: 245,
      planType: 'free',
      resetWindowUtc: '00:00 UTC (21:00 BRT)'
    });
    expect(snap2.cached).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
