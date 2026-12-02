import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeYugabyteSql: vi.fn(),
  sendBrevoEmail: vi.fn()
}));

vi.mock('$lib/server/yugabyte', () => ({ executeYugabyteSql: mocks.executeYugabyteSql }));
vi.mock('$lib/server/brevo', () => ({ sendBrevoEmail: mocks.sendBrevoEmail }));
vi.mock('$lib/server/email-templates', () => ({
  generateEmailHtml: () => ({ subject: 'Novo capítulo', html: '<p>Novo capítulo</p>' })
}));

import { createNotification, processPendingEmailOutbox } from '../src/lib/server/notifications';

const recipientId = 'aaaaaaaa-0000-4000-8000-000000000001';

describe('chapter notification email queue', () => {
  beforeEach(() => {
    mocks.executeYugabyteSql.mockReset();
    mocks.sendBrevoEmail.mockReset();
  });

  it('writes the email to the same YSQL outbox the processor claims', async () => {
    const queued: Record<string, any> = {};

    mocks.executeYugabyteSql.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('FROM public."user"')) {
        return { rows: [{ email: 'reader@example.test', name: 'Leitor' }] };
      }
      if (sql.includes('INSERT INTO public.notifications')) {
        return { rows: [{ id: 'notification-1' }] };
      }
      if (sql.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        const id = 'outbox-1';
        queued[id] = {
          id,
          recipient_email: params[2],
          subject: params[3],
          html_body: params[4],
          priority: params[5],
          attempts: 1,
          status: 'PROCESSING',
          delivery_status: 'QUEUED'
        };
        return { rows: [{ id }] };
      }
      if (sql.includes('claim_scan_email_outbox_ysql')) {
        return { rows: Object.values(queued) };
      }
      return { rows: [] };
    });
    mocks.sendBrevoEmail.mockResolvedValue({ success: true, status: 201, messageId: 'brevo-1' });

    const created = await createNotification(
      {
        recipientUserId: recipientId,
        type: 'NEW_CHAPTER',
        title: 'Novo capítulo',
        body: 'Capítulo 2 disponível.',
        deepLink: '/ler/2'
      },
      { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    );

    expect(created).toMatchObject({ notificationId: 'notification-1', emailQueued: true, outboxId: 'outbox-1' });
    expect(mocks.executeYugabyteSql).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO public.scan_email_outbox_ysql'),
      expect.arrayContaining(['email:notification-1']),
      expect.anything()
    );

    const processed = await processPendingEmailOutbox(10, undefined, { HYPERDRIVE: { connectionString: 'postgres://isolated' } });

    expect(processed).toMatchObject({ processed: 1, sent: 1, failed: 0 });
    expect(mocks.sendBrevoEmail).toHaveBeenCalledOnce();
    expect(mocks.sendBrevoEmail).toHaveBeenCalledWith(
      expect.objectContaining({ toEmail: 'reader@example.test', subject: 'Novo capítulo' })
    );
  });
});
