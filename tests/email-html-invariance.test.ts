import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({
  env: {
    BREVO_API_KEY: 'xkeysib-html-test',
    SENDER_API_KEY: 'jwt.html.sender',
    SENDPULSE_API_KEY: 'sp_html_bearer',
    BREVO_FROM_EMAIL: 'noreply@projectnox.org',
    BREVO_FROM_NAME: 'Project Nox',
    SENDER_FROM_EMAIL: 'noreply@projectnox.org',
    SENDER_FROM_NAME: 'Project Nox',
    SENDPULSE_FROM_EMAIL: 'noreply@projectnox.org',
    SENDPULSE_FROM_NAME: 'Project Nox'
  }
}));

import { generateEmailHtml } from '../src/lib/server/email-templates';
import { buildAccountEmailNoticeHtml, buildAccountEmailNoticeText } from '../src/lib/server/account-email-outbox';
import { sendTransactionalEmail } from '../src/lib/server/email-service';

const ORIGINAL_FETCH = globalThis.fetch;

beforeEach(() => {
  delete process.env.NOX_EMAIL_MODE;
  delete process.env.EMAIL_TRANSPORT;
  delete process.env.BREVO_TRANSPORT;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

describe('Rule II: Approved HTML & visual identity invariance across Brevo, Sender, and SendPulse', () => {
  it('transports exact byte-for-byte HTML and visual tokens across all 3 providers without redesign', async () => {
    const capturedBodies: Array<{ url: string; body: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any, init: any) => {
        capturedBodies.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ messageId: 'id-1', id: 'id-1', data: { id: 'id-1' } }), { status: 201 });
      })
    );

    const samples = [
      {
        eventType: 'AUTH_RECOVERY',
        scanId: null,
        rendered: generateEmailHtml({
          type: 'AUTH_RECOVERY',
          title: 'Recuperação de Senha',
          body: 'Recebemos uma solicitação para redefinir a senha da sua conta Project Nox.',
          deepLink: 'https://projectnox.org/auth/confirm?token_hash=abc&type=recovery',
          recipientName: 'Leitor Teste',
          ctaLabel: 'Redefinir Minha Senha',
          securityNotice: 'O link expira em 1 hora.'
        })
      },
      {
        eventType: 'STAGE_READY',
        scanId: 'scan-1',
        rendered: generateEmailHtml({
          type: 'STAGE_READY',
          title: 'Tradução liberada: Solo Leveling Cap. #12',
          body: 'A etapa "Tradução" já está disponível para execução.',
          deepLink: '/scan/project-nox?tab=pipeline&stage=traducao',
          context: 'Project Nox • Tradução',
          recipientName: 'Tradutor Teste',
          meta: { Obra: 'Solo Leveling', Capítulo: '#12', Etapa: 'Tradução' }
        })
      },
      {
        eventType: 'APPLICATION_APPROVED',
        scanId: 'scan-1',
        rendered: generateEmailHtml({
          type: 'APPLICATION_APPROVED',
          title: 'Inscrição aprovada na Project Nox!',
          body: 'Parabéns! Sua inscrição foi aprovada.',
          deepLink: '/scan/project-nox',
          context: 'Project Nox',
          recipientName: 'Candidato Teste',
          meta: { Scan: 'Project Nox', Status: 'Aprovada' }
        })
      }
    ];

    for (const s of samples) {
      const res = await sendTransactionalEmail({
        eventType: s.eventType,
        toEmail: 'recipient@gmail.com',
        toName: 'Tester',
        subject: s.rendered.subject,
        htmlContent: s.rendered.html,
        textContent: s.rendered.text,
        scanId: s.scanId
      });
      expect(res.success).toBe(true);
    }

    expect(capturedBodies).toHaveLength(3);

    // 1. Brevo payload preserves exact HTML & approved brand identity
    const brevoHtml = capturedBodies[0].body.htmlContent;
    expect(brevoHtml).toBe(samples[0].rendered.html);

    // 2. Sender payload preserves exact HTML & approved brand identity
    const senderHtml = capturedBodies[1].body.html;
    expect(senderHtml).toBe(samples[1].rendered.html);

    // 3. SendPulse payload decodes from Base64 UTF-8 to exact byte-for-byte HTML
    const sendpulseHtml = Buffer.from(capturedBodies[2].body.email.html, 'base64').toString('utf8');
    expect(sendpulseHtml).toBe(samples[2].rendered.html);

    // All three carry the exact approved logo, dark/light/mobile CSS rules & color palette
    for (const html of [brevoHtml, senderHtml, sendpulseHtml]) {
      expect(html).toContain('https://projectnox.org/brand/nox-logo-email.png');
      expect(html).toContain('#07080d');
      expect(html).toContain('#111422');
      expect(html).toContain('#dfc28d');
      expect(html).toContain('#b59af5');
      expect(html).toContain('#7c3aed');
      expect(html).toContain('@media (prefers-color-scheme: light)');
      expect(html).toContain('@media only screen and (max-width: 600px)');
      expect(html).not.toMatch(/\{\{[^}]+\}\}/);
    }

    // Account email change notice also preserves exact HTML over SendPulse
    const noticeHtml = buildAccountEmailNoticeHtml('n***@gmail.com');
    const noticeText = buildAccountEmailNoticeText('n***@gmail.com');
    await sendTransactionalEmail({
      eventType: 'ACCOUNT_EMAIL_CHANGE_NOTICE',
      toEmail: 'old@gmail.com',
      subject: 'Aviso de segurança: e-mail da sua conta foi alterado',
      htmlContent: noticeHtml,
      textContent: noticeText
    });
    const decodedNotice = Buffer.from(capturedBodies[3].body.email.html, 'base64').toString('utf8');
    expect(decodedNotice).toBe(noticeHtml);
    expect(decodedNotice).toContain('https://projectnox.org/brand/nox-logo-email.png');
  });

  it('strips List-Unsubscribe headers on mandatory security notifications across providers', async () => {
    const capturedHeaders: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: any, init: any) => {
        const parsed = JSON.parse(String(init.body));
        capturedHeaders.push(parsed.headers || parsed.email?.headers || null);
        return new Response(JSON.stringify({ messageId: 'sec-1', id: 'sec-1' }), { status: 201 });
      })
    );

    const rendered = generateEmailHtml({
      type: 'ACCOUNT_EMAIL_CHANGE_NOTICE',
      title: 'Aviso de alteração de e-mail',
      body: 'Seu e-mail foi atualizado.',
      deepLink: '/me?tab=security'
    });

    await sendTransactionalEmail({
      eventType: 'ACCOUNT_EMAIL_CHANGE_NOTICE',
      toEmail: 'old@gmail.com',
      subject: rendered.subject,
      htmlContent: rendered.html,
      textContent: rendered.text,
      customHeaders: {
        'List-Unsubscribe': '<https://projectnox.org/unsubscribe>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        'X-Custom-Keep': 'true'
      }
    });

    expect(capturedHeaders[0]).toEqual({ 'X-Custom-Keep': 'true' });
  });
});
