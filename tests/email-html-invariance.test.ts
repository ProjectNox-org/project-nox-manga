import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({
  env: {
    BREVO_API_KEY: 'xkeysib-html-test',
    SENDPULSE_API_KEY: 'sp_html_bearer',
    MAILJET_API_KEY: 'mj_html_pub',
    MAILJET_SECRET_KEY: 'mj_html_sec',
    RESEND_API_KEY: 're_html_key',
    BREVO_FROM_EMAIL: 'noreply@projectnox.org',
    BREVO_FROM_NAME: 'Project Nox',
    SENDPULSE_FROM_EMAIL: 'noreply@projectnox.org',
    SENDPULSE_FROM_NAME: 'Project Nox',
    MAILJET_FROM_EMAIL: 'noreply@projectnox.org',
    MAILJET_FROM_NAME: 'Project Nox',
    RESEND_FROM_EMAIL: 'noreply@projectnox.org',
    RESEND_FROM_NAME: 'Project Nox'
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

describe('Rule II: Approved HTML & visual identity invariance across Brevo, SendPulse, Mailjet, and Resend', () => {
  it('transports exact byte-for-byte HTML and visual tokens across all 4 providers without redesign', async () => {
    const capturedBodies: Array<{ url: string; body: any }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: any, init: any) => {
        capturedBodies.push({ url: String(url), body: JSON.parse(String(init.body)) });
        return new Response(
          JSON.stringify({
            messageId: 'id-1',
            id: 'id-1',
            Messages: [{ Status: 'success', To: [{ MessageID: 12345 }] }]
          }),
          { status: 201 }
        );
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
        eventType: 'TICKET_MODERATION',
        scanId: null,
        rendered: generateEmailHtml({
          type: 'TICKET_MODERATION',
          title: 'Denúncia de Moderação',
          body: 'Nova ocorrência registrada.',
          deepLink: '/admin/tickets?tab=moderacao&ticket=t-1',
          recipientName: 'Moderador Teste'
        })
      },
      {
        eventType: 'SECURITY_2FA_ENABLED',
        scanId: null,
        rendered: generateEmailHtml({
          type: 'SECURITY_2FA_ENABLED',
          title: 'Autenticação em duas etapas ativada',
          body: 'Seu 2FA foi ativado.',
          deepLink: '/me?tab=security',
          recipientName: 'Leitor Teste'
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

    expect(capturedBodies).toHaveLength(4);

    // 1. Brevo payload preserves exact HTML & approved brand identity
    const brevoHtml = capturedBodies[0].body.htmlContent;
    expect(brevoHtml).toBe(samples[0].rendered.html);

    // 2. SendPulse payload decodes from Base64 UTF-8 to exact byte-for-byte HTML
    const sendpulseHtml = Buffer.from(capturedBodies[1].body.email.html, 'base64').toString('utf8');
    expect(sendpulseHtml).toBe(samples[1].rendered.html);

    // 3. Mailjet payload preserves exact HTML & disables tracking
    const mailjetHtml = capturedBodies[2].body.Messages[0].HTMLPart;
    expect(mailjetHtml).toBe(samples[2].rendered.html);
    expect(capturedBodies[2].body.Messages[0].TrackClicks).toBe('disabled');
    expect(capturedBodies[2].body.Messages[0].TrackOpens).toBe('disabled');

    // 4. Resend payload preserves exact HTML
    const resendHtml = capturedBodies[3].body.html;
    expect(resendHtml).toBe(samples[3].rendered.html);

    // All four carry the exact approved logo, dark/light/mobile CSS rules & color palette
    for (const html of [brevoHtml, sendpulseHtml, mailjetHtml, resendHtml]) {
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

    // Account email change notice preserves exact HTML over Resend
    const noticeHtml = buildAccountEmailNoticeHtml('n***@gmail.com');
    const noticeText = buildAccountEmailNoticeText('n***@gmail.com');
    await sendTransactionalEmail({
      eventType: 'ACCOUNT_EMAIL_CHANGE_NOTICE',
      toEmail: 'old@gmail.com',
      subject: 'Aviso de segurança: e-mail da sua conta foi alterado',
      htmlContent: noticeHtml,
      textContent: noticeText
    });
    expect(capturedBodies[4].body.html).toBe(noticeHtml);
    expect(capturedBodies[4].body.html).toContain('https://projectnox.org/brand/nox-logo-email.png');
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
