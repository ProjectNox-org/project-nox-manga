import { describe, expect, it, vi } from 'vitest';

// Mirrors production PG18 (2026-12-03): reports/scan_partner_requests lack deleted_at.
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string) => {
    if (sql.includes('deleted_at')) throw new Error('column "deleted_at" does not exist');
    return { rows: [] };
  },
}));

import { load } from '../src/routes/admin/tickets/+page.server';

const run = (tab: string) =>
  (load as any)({
    locals: { user: { id: '10000000-0000-4000-8000-000000000001' }, role: 'ADMIN' },
    url: new URL(`https://nox.invalid/admin/tickets?tab=${tab}`),
    platform: { env: {} },
  });

describe('tickets loader does not disguise SQL failures as empty queues (B-032)', () => {
  it.each(['relatorios', 'scans', 'moderacao'])('flags the failure on %s', async (tab) => {
    const data = await run(tab);
    expect(data.ticketsQueryFailed).toBe(true);
  });
});
