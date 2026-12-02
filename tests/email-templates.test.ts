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
      expect(html).toContain('PROJECT NOX');
      expect(html).toContain('PROJECT');
      expect(html).toContain('NOX');
      expect(html).toContain('#dfc28d'); // Gold
      expect(html).toContain('#b59af5'); // Purple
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
  const allTypes = [
    'TICKET_REPORT',
    'TICKET_SCAN_APPLICATION',
    'TICKET_MODERATION',
    'TASK_ASSIGNED',
    'STAGE_READY',
    'QC_ISSUE',
    'REWORK',
    'APPLICATION',
    'APPLICATION_RECEIVED',
    'APPLICATION_APPROVED',
    'APPLICATION_UPDATE',
    'MURAL_POST',
    'MENTION',
    'ROLE_MENTION',
    'REPLY_CHAT',
    'REPLY_COMMENT',
    'NEW_CHAPTER',
    'LEVEL_UP',
    'ACHIEVEMENT',
    'SYSTEM',
    'PIPELINE_STAGE_AVAILABLE',
    'DEADLINE_WARNING',
    'DEADLINE_EXTENDED',
    'STAGE_DEVOLVED',
    'TASK_REMINDER_STALE',
    'STAGE_UNCLAIMED_REMINDER',
    'SCAN_INVITE',
    'SCAN_ROLE_UPDATED',
    'SECURITY_PASSWORD_CHANGED',
    'SECURITY_EMAIL_CHANGED'
  ];

  for (const type of allTypes) {
    it(`renders valid email for type ${type}`, () => {
      const res = generateEmailHtml({
        type,
        title: `Teste de Notificação para ${type}`,
        body: `Corpo detalhado da mensagem de teste para ${type}.`,
        deepLink: '/admin/tickets',
        context: 'Distant Sky — Cap. #12',
        recipientName: 'Awerkori',
        actorName: 'Moderador Nox',
        meta: {
          'Obra': 'Distant Sky',
          'Capítulo': '12',
          'Status': 'Pendente'
        }
      });

      expect(res.subject).toBeTruthy();
      expect(res.html).toContain('<!DOCTYPE html>');
      expect(res.html).toContain('lang="pt-BR"');
      // Logo lockup colors and centered alignment
      expect(res.html).toContain('#dfc28d'); // Gold PROJECT
      expect(res.html).toContain('#b59af5'); // Purple NOX
      expect(res.html).toContain('PROJECT');
      expect(res.html).toContain('NOX');
      // Recipient name
      expect(res.html).toContain('Awerkori');
      // Metadata table
      expect(res.html).toContain('Distant Sky');
      // Fallback link
      expect(res.html).toContain('https://projectnox.org/admin/tickets');
      // Button arrow rendering: clean single Unicode arrow, no double escaping or entity leakage
      expect(res.html).toContain(' →');
      expect(res.html).not.toContain('&amp;rarr;');
      expect(res.html).not.toContain('&rarr; →');
      expect(res.html).not.toContain('→ →');
      expect(res.html).not.toContain('&amp;amp;');
      // Plain text version
      expect(res.text).toContain('Awerkori');
      expect(res.text).toContain('https://projectnox.org/admin/tickets');
    });
  }

  it('renders a plain-text alternative with official identity, metadata and security notice', () => {
    const res = generateEmailHtml({
      type: 'SECURITY_EMAIL_CHANGED',
      title: 'E-mail alterado',
      body: 'Seu novo e-mail <novo@example.com> foi confirmado & salvo.',
      deepLink: '/me/settings',
      recipientName: 'Awerkori',
      meta: { 'Endereço': 'novo@example.com' },
      securityNotice: 'Se não foi você, redefina sua senha.'
    });

    expect(res.text).toContain('PROJECT NOX');
    expect(res.text).toContain('Project Nox — projectnox.org');
    expect(res.text).toContain('Awerkori');
    expect(res.text).toContain('E-mail alterado');
    expect(res.text).toContain('Endereço: novo@example.com');
    expect(res.text).toContain('Seu novo e-mail <novo@example.com> foi confirmado & salvo.');
    expect(res.text).toContain('Acessar: https://projectnox.org/me/settings');
    expect(res.text).toContain('Se não foi você, redefina sua senha.');
    // Plain text stays literal while the HTML variant escapes untrusted content.
    expect(res.html).toContain('&lt;novo@example.com&gt;');
    expect(res.html).toContain('&amp;');
    expect(res.text).not.toContain('&lt;');
  });

  it('meta rows wrap long unbroken e-mail addresses instead of clipping them', () => {
    const longEmail = 'endereco.novo.muito.extenso.da.conta@subdominio.example.invalid';
    const res = generateEmailHtml({
      type: 'SECURITY_EMAIL_CHANGED',
      title: 'Seu e-mail foi alterado',
      body: 'O e-mail da conta foi alterado.',
      deepLink: '/me/settings',
      recipientName: 'Awerkori',
      meta: { 'Novo e-mail': longEmail, 'Data': '30/11/2026 19:00' }
    });

    // Regression: the meta value cell must allow long tokens to wrap; a fixed-layout
    // table with overflow:hidden otherwise clips an unbreakable address at the edge.
    expect(res.html).toContain(longEmail);
    expect(res.html).toMatch(
      /<td[^>]*overflow-wrap: anywhere; word-break: break-word;[^>]*>\s*endereco\.novo\.muito\.extenso/
    );
    // Both the meta value cell and the highlighted body box must wrap long tokens.
    expect(res.html.match(/overflow-wrap: anywhere; word-break: break-word;/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });
});
