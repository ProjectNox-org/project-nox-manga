import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildAccountEmailNoticeHtml, buildAccountEmailNoticeText, maskEmail } from '../src/lib/server/account-email-outbox';
import { EMAIL_EVENT_ROUTES } from '../src/lib/server/email-router';
import { generateEmailHtml } from '../src/lib/server/email-templates';
import { formatRecipientGreetingName } from '../src/lib/server/recipient-identity';

describe('Integral centering & public-name personalization across all 36 active templates', () => {
  const activeTypes = Object.entries(EMAIL_EVENT_ROUTES)
    .filter(([, route]) => route.sendEmail)
    .map(([type]) => type);

  it('covers exactly 36 active email templates with centered alignment tokens and Awerkori greeting', () => {
    expect(activeTypes).toHaveLength(36);

    let templatesWithMetaTable = 0;
    for (const type of activeTypes) {
      const recipientName = formatRecipientGreetingName({
        displayName: 'Awerkori',
        username: '@awerkori_handle'
      });
      const rendered = generateEmailHtml({
        type,
        title: `Título de validação ${type}`,
        body: 'Conteúdo estruturado de notificação do Project Nox.',
        deepLink: '/scan?tab=pipeline',
        context: 'Project Nox • Editorial',
        recipientName,
        actorName: 'Awerkori',
        meta: { Usuário: 'Awerkori', Referência: 'REF-2026-12' },
        securityNotice: 'Aviso institucional do sistema.'
      });

      expect(rendered.html).toContain('align="center" class="content-cell" style="padding: 30px 32px 32px 32px; text-align: center;"');
      expect(rendered.html).toContain('class="greeting-text" style="margin: 0 0 14px 0; font-size: 15px; color: #cbd5e1; line-height: 1.5; text-align: center;');
      expect(rendered.html).toContain('class="main-title" style="margin: 0 0 16px 0; font-size: 21px; font-weight: 800; color: #ffffff; line-height: 1.35; letter-spacing: -0.01em; text-align: center;');
      expect(rendered.html).toContain('class="body-box" style="background-color: #171b2e; border: 1px solid #29304a; border-top: 3px solid');
      expect(rendered.html).toContain('text-align: center; overflow-wrap: anywhere; word-break: break-word;">');
      if (rendered.html.includes('class="meta-table"')) {
        templatesWithMetaTable += 1;
        expect(rendered.html).toContain('<td align="center" class="meta-key"');
      }
      expect(rendered.html).toContain('align="center" class="footer-cell"');
      expect(rendered.html).toContain('Olá, <strong class="greeting-strong"');
      expect(rendered.html).toContain('>Awerkori</strong>,');
      expect(rendered.text).toContain('Olá, Awerkori,');
      expect(rendered.html).not.toContain('Isaque');
    }
    expect(templatesWithMetaTable).toBeGreaterThanOrEqual(20);
  });

  it('centers account-email-change notice with recipient public name while staying within 2048 chars', () => {
    const html = buildAccountEmailNoticeHtml(maskEmail('novo@gmail.com'), 'Awerkori');
    const text = buildAccountEmailNoticeText(maskEmail('novo@gmail.com'), 'Awerkori');
    expect(html.length).toBeLessThanOrEqual(2048);
    expect(html).toContain('https://projectnox.org/brand/nox-logo-email.png');
    expect(html).toContain('text-align:center;');
    expect(html).toContain('Olá, <strong style="color:#fff;">Awerkori</strong>,');
    expect(text).toContain('Olá, Awerkori, o endereço de e-mail');
  });

  it('centers all 4 Supabase fallback auth HTML templates', () => {
    for (const tpl of ['confirmation', 'recovery', 'email_change', 'invite']) {
      const html = readFileSync(`supabase/templates/${tpl}.html`, 'utf8');
      expect(html).toContain('align="center" style="padding:32px 32px 36px 32px;text-align:center;"');
    }
  });

  it('rejects raw email addresses and UUIDs as display greeting names while supporting Unicode, escaping and fallbacks', () => {
    expect(formatRecipientGreetingName({ displayName: 'awerkori@gmail.com', username: '@awerkori' })).toBe('awerkori');
    expect(
      formatRecipientGreetingName({
        displayName: '11111111-1111-4111-8111-111111111111',
        username: '@awerkori'
      })
    ).toBe('awerkori');
    expect(formatRecipientGreetingName({ displayName: 'Érika   Nox-Łukasz  🌸', username: 'erika' })).toBe(
      'Érika Nox-Łukasz 🌸'
    );
    expect(formatRecipientGreetingName({ displayName: 'A'.repeat(120) })?.length).toBe(80);
    expect(formatRecipientGreetingName({ displayName: null, username: null, metaDisplayName: null })).toBeUndefined();

    const xssRendered = generateEmailHtml({
      type: 'AUTH_CONFIRMATION',
      title: 'Confirme',
      body: 'Corpo',
      deepLink: '/auth/confirm',
      recipientName: '<img src=x onerror=alert(1)>'
    });
    expect(xssRendered.html).not.toContain('<img src=x');
    expect(xssRendered.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});
