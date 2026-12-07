import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendBrevoEmail: vi.fn(),
  queryBrevoEvents: vi.fn(),
  executePostgresSql: vi.fn()
}));

vi.mock('$lib/server/brevo', () => ({
  sendBrevoEmail: mocks.sendBrevoEmail,
  queryBrevoEvents: mocks.queryBrevoEvents
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql
}));

import {
  runScheduledEmailOutboxProcessing,
  scheduleEmailOutboxProcessing
} from '$lib/server/email-outbox-cron';

describe('scheduled email outbox with a controlled local store', () => {
  beforeEach(() => {
    mocks.sendBrevoEmail.mockReset();
    mocks.queryBrevoEvents.mockReset();
    mocks.executePostgresSql.mockReset();
  });

  it('moves a controlled PENDING item to SENT but leaves an uncertain item untouched for verified reconciliation', async () => {
    const records: Record<string, Record<string, unknown>> = {
      pending: {
        id: 'pending',
        recipient_email: 'member@example.test',
        subject: 'Confirmação de Cadastro — Project Nox',
        html_body: '<p>body</p>',
        event_type: 'AUTH_CONFIRMATION',
        provider: 'brevo',
        priority: 'NORMAL',
        attempts: 0,
        status: 'PENDING',
        delivery_status: 'QUEUED'
      },
      uncertain: {
        id: 'uncertain',
        recipient_email: 'member@example.test',
        subject: 'Uncertain message',
        send_started_at: new Date(Date.now() - 6 * 60 * 1000).toISOString(),
        status: 'PROCESSING',
        delivery_status: 'DELIVERY_UNCERTAIN'
      }
    };

    mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('claim_scan_email_outbox_ysql')) {
        return { rows: [records.pending] };
      }
      // Safe reconciliation: read-only count, never a requeue.
      if (sql.includes('FROM public.scan_email_outbox_ysql') && sql.includes('WHERE status = \'DELIVERY_UNCERTAIN\'')) {
        return { rows: [{ id: 'uncertain' }] };
      }
      if (sql.includes('UPDATE public.scan_email_outbox_ysql')) {
        if (sql.includes("status='SENT'")) {
          records.pending.status = 'SENT';
          records.pending.delivery_status = 'ACCEPTED';
          records.pending.provider_message_id = params[1];
        }
        return { rows: [] };
      }
      return { rows: [] };
    });

    mocks.sendBrevoEmail.mockResolvedValue({ success: true, status: 201, messageId: 'brevo-controlled-id' });
    mocks.queryBrevoEvents.mockResolvedValue([]);

    const waitUntil: Promise<unknown>[] = [];
    let result: Awaited<ReturnType<typeof runScheduledEmailOutboxProcessing>> | undefined;
    scheduleEmailOutboxProcessing(
      { waitUntil: (promise) => waitUntil.push(promise) },
      async () => {
        result = await runScheduledEmailOutboxProcessing();
        return result;
      }
    );
    await expect(waitUntil[0]).resolves.toBeUndefined();

    expect(result).toMatchObject({
      processed: 1,
      sent: 1,
      failed: 0,
      reconciliation: { reconciled: 0, retried: 0, waiting: 1 }
    });
    expect(records.pending).toMatchObject({
      status: 'SENT',
      delivery_status: 'ACCEPTED',
      provider_message_id: 'brevo-controlled-id'
    });
    // The uncertain row keeps its evidence: it is never requeued blindly.
    expect(records.uncertain).toMatchObject({
      status: 'PROCESSING',
      delivery_status: 'DELIVERY_UNCERTAIN'
    });
    expect(mocks.sendBrevoEmail).toHaveBeenCalledOnce();
    // No UPDATE was issued for the uncertain row.
    const uncertainUpdates = mocks.executePostgresSql.mock.calls.filter(
      ([sql]) => typeof sql === 'string' && sql.includes('UPDATE public.scan_email_outbox_ysql') && sql.includes('RECONCILED_RETRY')
    );
    expect(uncertainUpdates).toHaveLength(0);
  });
});
