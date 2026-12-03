import { describe, expect, it, vi } from 'vitest';

// Simulates losing the race: another operator's claim committed first, so the guarded UPDATE matches no row.
const calls: string[] = [];
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string) => {
    calls.push(sql);
    if (sql.includes('SELECT id, assigned_to')) return { rows: [{ id: 'r1', assigned_to: null, status: 'NOVO' }], rowCount: 1 };
    if (sql.trim().startsWith('UPDATE public.reports')) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 1 };
  },
}));

import { actions } from '../src/routes/admin/tickets/+page.server';

describe('claimTicket under concurrency (B-037)', () => {
  it('answers 409 when another operator claimed the report between the check and the update', async () => {
    const form = new FormData();
    form.set('ticket_id', '20000000-0000-4000-8000-000000000001');
    form.set('ticket_type', 'report');
    const res: any = await (actions as any).claimTicket({
      request: new Request('https://nox.invalid/admin/tickets?/claimTicket', { method: 'POST', body: form }),
      locals: { user: { id: '10000000-0000-4000-8000-000000000002' }, role: 'STAFF_SITE' },
      platform: { env: {} },
    });
    expect(res?.status).toBe(409);
    const update = calls.find((s) => s.trim().startsWith('UPDATE public.reports'));
    expect(update).toContain('assigned_to IS NULL OR assigned_to = $1');
    expect(calls.some((s) => s.includes('ticket_claim'))).toBe(false);
  });
});
