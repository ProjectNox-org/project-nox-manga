import { describe, expect, it, vi } from 'vitest';

const queries: string[] = [];
let rows: Record<string, any[]> = {};
vi.mock('$lib/server/postgres', () => ({
  withPostgresTransaction: async (_env: any, fn: any) =>
    fn({
      query: async (sql: string) => {
        queries.push(sql);
        const key = Object.keys(rows).find((k) => sql.includes(k));
        return { rows: key ? rows[key] : [] };
      },
    }),
}));

import { decidePartnerRequest, partnerSlug } from '../src/lib/server/scan-partner-review';

const req = { id: 'r1', user_id: 'u1', scan_name: 'Nova Scan', scan_slug: 'nova-scan', status: 'PENDING' };
const run = (action: 'APPROVE' | 'REJECT' = 'APPROVE') =>
  decidePartnerRequest({}, { requestId: 'r1', reviewerId: 'admin', action, reason: null, meta: {} });

describe('scan partner review (M21, B-100)', () => {
  it('refuses a taken slug without touching the existing Scan', async () => {
    queries.length = 0;
    rows = { 'FROM public.scan_partner_requests': [req], 'FROM public.scans WHERE slug': [{ name: 'Scan Antiga' }] };
    expect(await run()).toMatchObject({ ok: false, status: 409 });
    expect(queries.some((q) => /INSERT INTO public\.scans|scan_members|UPDATE public\.scans/.test(q))).toBe(false);
  });

  it('decides a request only once', async () => {
    rows = { 'FROM public.scan_partner_requests': [{ ...req, status: 'APPROVED' }] };
    expect(await run('REJECT')).toMatchObject({ ok: false, status: 409 });
  });

  it('creates the Scan, its OWNER and an audit row when the slug is free', async () => {
    queries.length = 0;
    rows = { 'FROM public.scan_partner_requests': [req], 'INSERT INTO public.scans': [{ id: 's1' }] };
    expect(await run()).toMatchObject({ ok: true, scanId: 's1', slug: 'nova-scan' });
    expect(queries.some((q) => q.includes('ON CONFLICT'))).toBe(false);
    expect(queries.some((q) => q.includes("'scan_partner_approve'"))).toBe(true);
  });

  it('uses the requested slug, falling back to the name', () => {
    expect(partnerSlug({ scan_slug: 'Bad Slug!', scan_name: 'Ação Ótima' })).toBe('acao-otima');
  });
});
