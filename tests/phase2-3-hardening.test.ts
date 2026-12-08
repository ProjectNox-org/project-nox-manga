import { describe, expect, it, vi, beforeEach } from 'vitest';

const queryMock = vi.hoisted(() => vi.fn());
const sendBrevoEmailMock = vi.hoisted(() => vi.fn());

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: queryMock,
  yugabyteQuery: queryMock
}));

vi.mock('$lib/server/brevo', () => ({
  sendBrevoEmail: sendBrevoEmailMock
}));

vi.mock('$env/dynamic/private', () => ({
  env: {}
}));

import { generateEmailHtml } from '../src/lib/server/email-templates';
import { createNotification } from '../src/lib/server/notifications';
import { dispatchMentions, extractMentions } from '../src/lib/server/mentions';

describe('Phase 2-3 Security, Email & Notification Hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryMock.mockResolvedValue({ rows: [] });
    sendBrevoEmailMock.mockResolvedValue({ sent: true, messageId: 'msg-test' });
  });

  it('renders modernized HTML emails with official logo, light/dark CSS, preheader and differentiated footer', () => {
    const securityEmail = generateEmailHtml({
      type: 'SECURITY_2FA_ENABLED',
      recipientName: 'Leitor <script>x</script>',
      title: 'Autenticação em duas etapas ativada',
      body: 'O 2FA foi ativado na sua conta.',
      deepLink: '/me?tab=settings',
      ctaLabel: 'Gerenciar segurança'
    });

    expect(securityEmail.html).toContain('/brand/nox-logo-email.png');
    expect(securityEmail.html).toContain('@media (prefers-color-scheme: light)');
    expect(securityEmail.html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(securityEmail.html).not.toContain('<script>');
    expect(securityEmail.html).toContain('Aviso obrigatório de segurança e acesso da sua conta');
    expect(securityEmail.text).toContain('https://projectnox.org/me?tab=settings');

    const staffEmail = generateEmailHtml({
      type: 'STAFF_ROLE_UPDATED',
      recipientName: 'Membro',
      title: 'Promoção na Staff do Project Nox',
      body: 'Você agora atua como Staff do Site.',
      deepLink: '/admin',
      ctaLabel: 'Acessar painel'
    });

    expect(staffEmail.html).toContain('Comunicação operacional da equipe e plataforma');
    expect(staffEmail.html).not.toContain('/me?tab=notifications#preferencias');
    expect(staffEmail.text).toContain('https://projectnox.org/admin');
  });

  it('respects notification preferences for optional types while never suppressing SECURITY alerts', async () => {
    // 1. Optional NEW_CHAPTER suppressed when user disabled both email & in-app
    queryMock
      .mockResolvedValueOnce({
        rows: [{
          email_new_chapters: false,
          inapp_new_chapters: false,
          email_mentions: true,
          inapp_mentions: true,
          email_replies: true,
          inapp_replies: true,
          email_activity: true,
          inapp_activity: true
        }]
      });

    const suppressed = await createNotification({
      recipientUserId: 'u1',
      type: 'NEW_CHAPTER',
      title: 'Novo capítulo',
      body: 'Cap 10',
      deepLink: '/obra/demo'
    });
    expect(suppressed).toEqual({ notificationId: null, emailQueued: false });

    // 2. SECURITY_PASSWORD_CHANGED bypasses preference suppression cleanly
    queryMock.mockReset();
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'notif-sec-1' }] })
      .mockResolvedValue({ rows: [] });

    const secResult = await createNotification({
      recipientUserId: 'u1',
      type: 'SECURITY_PASSWORD_CHANGED',
      title: 'Senha alterada',
      body: 'Sua senha foi redefinida.',
      deepLink: '/me?tab=settings',
      skipEmail: true
    });
    expect(secResult.notificationId).toBe('notif-sec-1');
  });

  it('extracts unique mentions and syncs comment_mentions with deterministic dedupeKey', async () => {
    expect(extractMentions('Oi @Alice, @bob e @alice!')).toEqual(['alice', 'bob']);

    queryMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('FROM public.members') && text.includes('ANY($1::text[])')) {
        return { rows: [{ id: 'target-user', username: 'alice', display_name: 'Alice' }] };
      }
      if (text.includes('INSERT INTO public.notifications')) {
        return { rows: [{ id: 'notif-m-1' }] };
      }
      return { rows: [] };
    });

    const result = await dispatchMentions({
      locals: { user: { id: 'author-user', username: 'author' }, role: null, authState: 'AUTHENTICATED' },
      authorId: 'author-user',
      title: 'Menção em comentário',
      text: 'Veja isso @alice',
      deepLink: '/obra/demo#comment-c1',
      context: 'Demo Obra',
      commentId: 'c1',
      contextType: 'COMMENT'
    });

    expect(result).toEqual({ count: 1, notifiedUserIds: ['target-user'] });
    const sqlCalls = queryMock.mock.calls.map((c) => String(c[0]));
    expect(sqlCalls.some((sql) => sql.includes('DELETE FROM public.comment_mentions'))).toBe(true);
    expect(sqlCalls.some((sql) => sql.includes('INSERT INTO public.comment_mentions'))).toBe(true);
    expect(sqlCalls.some((sql) => sql.includes('scan_email_outbox_ysql'))).toBe(false);
    expect(sendBrevoEmailMock).not.toHaveBeenCalled();
  });

  it('delivers reader notifications in-app even when email_* legacy flags are true without queueing emails', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('FROM public.member_notification_preferences')) {
        return {
          rows: [{
            email_new_chapters: true,
            inapp_new_chapters: true,
            email_mentions: true,
            inapp_mentions: true,
            email_replies: true,
            inapp_replies: true,
            email_activity: true,
            inapp_activity: true
          }]
        };
      }
      if (text.includes('INSERT INTO public.notifications')) {
        return { rows: [{ id: 'notif-chap-1' }] };
      }
      return { rows: [] };
    });

    const chapRes = await createNotification({
      recipientUserId: 'u1',
      type: 'NEW_CHAPTER',
      title: 'Novo capítulo publicado',
      body: 'Cap 11 disponível.',
      deepLink: '/ler/cap-11'
    });

    expect(chapRes).toEqual({ notificationId: 'notif-chap-1', emailQueued: false, outboxId: undefined });
    const sqlCalls = queryMock.mock.calls.map((c) => String(c[0]));
    expect(sqlCalls.some((sql) => sql.includes('scan_email_outbox_ysql'))).toBe(false);
    expect(sendBrevoEmailMock).not.toHaveBeenCalled();
  });
});
