import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { generateEmailHtml } from '../src/lib/server/email-templates';

describe('authentication email templates', () => {
  for (const [name, type] of [
    ['confirmation', 'signup'],
    ['recovery', 'recovery'],
    ['email_change', 'email_change'],
    ['invite', 'invite']
  ]) {
    it(`${name} uses the site's token-hash callback without scripts or third-party links`, () => {
      const html = readFileSync(`supabase/templates/${name}.html`, 'utf8');
      expect(html).toContain('lang="pt-BR"');
      expect(html).toContain('https://projectnox.org/brand/nox-logo-email.png');
      expect(html).toContain('PROJECT NOX');
      expect(html).toContain('PROJECT');
      expect(html).toContain('NOX');
      expect(html).toContain('#dfc28d'); // Gold
      expect(html).toContain('#b59af5'); // Purple
      const tplIconPos = html.indexOf('https://projectnox.org/brand/nox-logo-email.png');
      const tplProjectPos = html.indexOf('PROJECT', tplIconPos);
      const tplNoxPos = html.indexOf('NOX', tplProjectPos);
      expect(tplIconPos).toBeGreaterThan(-1);
      expect(tplIconPos).toBeLessThan(tplProjectPos);
      expect(tplProjectPos).toBeLessThan(tplNoxPos);
      expect(html).toContain(
        `href="https://projectnox.org/auth/confirm?token_hash={{ .TokenHash }}&amp;type=${type}"`
      );
      expect(html).not.toContain('projectnox.com');
      expect(html).not.toMatch(/<script\b|\son\w+\s*=|javascript:/i);
      expect(html).not.toContain('{{ .ConfirmationURL }}');
      expect(html.match(/href=/g)).toHaveLength(1);
    });
  }
});

describe('transactional email generator (generateEmailHtml)', () => {
  const activeTemplateTypes = [
    'AUTH_CONFIRMATION',
    'AUTH_RECOVERY',
    'AUTH_EMAIL_CHANGE',
    'ACCOUNT_EMAIL_CHANGE_NOTICE',
    'SECURITY_PASSWORD_CHANGED',
    'SECURITY_2FA_ENABLED',
    'SECURITY_2FA_DISABLED',
    'SECURITY_RECOVERY_CODES_REGENERATED',
    'ACCOUNT_STATUS_CHANGED',
    'SECURITY_SESSIONS_REVOKED',
    'APPLICATION_RECEIVED',
    'APPLICATION_APPROVED',
    'APPLICATION_UPDATE',
    'STAGE_READY',
    'STAGE_DEVOLVED',
    'SCAN_CHAPTER_PUBLISHED',
    'TASK_ASSIGNED',
    'DEADLINE_WARNING',
    'DEADLINE_EXTENDED',
    'TASK_REMINDER_STALE',
    'STAGE_UNCLAIMED_REMINDER',
    'QC_ISSUE',
    'APPLICATION',
    'SCAN_INVITE',
    'SCAN_ROLE_UPDATED',
    'SCAN_MEMBER_REMOVED',
    'SCAN_OWNERSHIP_TRANSFER',
    'MENTION',
    'ROLE_MENTION',
    'MURAL_POST',
    'STAFF_ROLE_UPDATED',
    'TICKET_REPORT',
    'TICKET_SCAN_APPLICATION',
    'TICKET_MODERATION',
    'TICKET_WORK_REQUEST',
    'TICKET_ASSIGNED',
    'SYSTEM',
    'SYSTEM_ANNOUNCEMENT'
  ];

  for (const type of activeTemplateTypes) {
    it(`renders approved HTML & text email cleanly for active type ${type}`, () => {
      const res = generateEmailHtml({
        type,
        title: `Teste de Notificação para ${type}`,
        body: `Corpo detalhado da mensagem de teste para ${type}.`,
        deepLink: '/admin/tickets?tab=relatorios&ticket=req-1',
        context: 'Distant Sky — Cap. #12',
        recipientName: 'Awerkori',
        actorName: 'Moderador Nox',
        meta: {
          Obra: 'Distant Sky',
          Capítulo: '12',
          Status: 'Pendente'
        }
      });

      expect(res.subject).toBeTruthy();
      expect(res.html).toContain('<!DOCTYPE html>');
      expect(res.html).toContain('lang="pt-BR"');
      // Official icon & brand lockup colors in strict top-down hierarchy
      expect(res.html).toContain('https://projectnox.org/brand/nox-logo-email.png');
      expect(res.html).toContain('#dfc28d'); // Gold PROJECT
      expect(res.html).toContain('#b59af5'); // Purple NOX
      expect(res.html).toContain('PROJECT');
      expect(res.html).toContain('NOX');
      const iconPos = res.html.indexOf('https://projectnox.org/brand/nox-logo-email.png');
      const projectPos = res.html.indexOf('PROJECT', iconPos);
      const noxPos = res.html.indexOf('NOX', projectPos);
      const titlePos = res.html.indexOf(`Teste de Notificação para ${type}`, noxPos);
      const ctaPos = res.html.indexOf('cta-button', titlePos);
      const footerPos = res.html.indexOf('footer-cell', ctaPos);
      expect(iconPos).toBeGreaterThan(-1);
      expect(iconPos).toBeLessThan(projectPos);
      expect(projectPos).toBeLessThan(noxPos);
      expect(noxPos).toBeLessThan(titlePos);
      expect(titlePos).toBeLessThan(ctaPos);
      expect(ctaPos).toBeLessThan(footerPos);
      if (type === 'ACCOUNT_EMAIL_CHANGE_NOTICE') {
        expect(res.html).toContain('ALERTA DE SEGURANÇA');
        expect(res.html).toContain('Aviso obrigatório de segurança e acesso');
      }
      // Recipient name & metadata
      expect(res.html).toContain('Awerkori');
      expect(res.html).toContain('Distant Sky');
      // Properly escaped CTA link & query string
      expect(res.html).toContain('href="https://projectnox.org/admin/tickets?tab=relatorios&amp;ticket=req-1"');
      // Button arrow rendering: clean single Unicode arrow, no double escaping or entity leakage
      expect(res.html).toContain(' →');
      expect(res.html).not.toContain('&amp;rarr;');
      expect(res.html).not.toContain('&rarr; →');
      expect(res.html).not.toContain('→ →');
      expect(res.html).not.toContain('&amp;amp;');
      // No legacy reader preference footer link on active operational/security emails
      expect(res.html).not.toContain('Gerenciar preferências de notificação');
      // Plain text version
      expect(res.text).toContain('Awerkori');
      expect(res.text).toContain('https://projectnox.org/admin/tickets?tab=relatorios&ticket=req-1');
    });
  }

  it('renders a plain-text alternative with official identity, metadata and security notice', () => {
    const res = generateEmailHtml({
      type: 'SECURITY_PASSWORD_CHANGED',
      title: 'Senha alterada',
      body: 'A senha da conta <teste@example.com> foi alterada & sessões encerradas.',
      deepLink: '/me?tab=settings',
      recipientName: 'Awerkori',
      meta: { Conta: 'teste@example.com' },
      securityNotice: 'Se não foi você, redefina sua senha.'
    });

    expect(res.text).toContain('PROJECT NOX');
    expect(res.text).toContain('Project Nox — projectnox.org');
    expect(res.text).toContain('Awerkori');
    expect(res.text).toContain('Senha alterada');
    expect(res.text).toContain('Conta: teste@example.com');
    expect(res.text).toContain('A senha da conta <teste@example.com> foi alterada & sessões encerradas.');
    expect(res.text).toContain('Acessar: https://projectnox.org/me?tab=settings');
    expect(res.text).toContain('Se não foi você, redefina sua senha.');
    expect(res.html).toContain('&lt;teste@example.com&gt;');
    expect(res.html).toContain('&amp;');
    expect(res.text).not.toContain('&lt;');
  });

  it('meta rows wrap long unbroken tokens instead of clipping them', () => {
    const longToken = 'endereco.novo.muito.extenso.da.conta@subdominio.example.invalid';
    const res = generateEmailHtml({
      type: 'ACCOUNT_STATUS_CHANGED',
      title: 'Situação da conta atualizada',
      body: 'Status atualizado.',
      deepLink: '/me',
      recipientName: 'Awerkori',
      meta: { Referência: longToken, Data: '06/12/2026 19:00' }
    });

    expect(res.html).toContain(longToken);
    expect(res.html).toMatch(
      /<td[^>]*overflow-wrap: anywhere; word-break: break-word;[^>]*>\s*endereco\.novo\.muito\.extenso/
    );
    expect(res.html.match(/overflow-wrap: anywhere; word-break: break-word;/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });
});
