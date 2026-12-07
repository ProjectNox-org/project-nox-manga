import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/postgres', () => ({ executePostgresSql: async () => ({ rows: [], rowCount: 0 }) }));

import { attachmentTypeAllowed, canEditReportMessage, reportFilterSql } from '../src/lib/server/report-tickets';

describe('report tickets (M20)', () => {
  it('accepts an attachment only when the real type matches the extension', () => {
    expect(attachmentTypeAllowed('print.PNG', 'png')).toBe(true);
    expect(attachmentTypeAllowed('foto.jpeg', 'jpeg')).toBe(true);
    expect(attachmentTypeAllowed('fake.png', 'pdf')).toBe(false);
    expect(attachmentTypeAllowed('setup.exe', 'unknown')).toBe(false);
    expect(attachmentTypeAllowed('arquivo.zip', 'zip')).toBe(false);
    expect(attachmentTypeAllowed('semextensao', 'png')).toBe(false);
  });

  it('lets only the author edit, within 15 minutes, while the ticket is open', () => {
    const now = Date.parse('2026-12-04T12:00:00Z');
    const msg = { author_id: 'a', created_at: '2026-12-04T11:50:00Z', deleted_at: null };
    expect(canEditReportMessage(msg, 'a', 'EM_ANALISE', now)).toBe(true);
    expect(canEditReportMessage(msg, 'b', 'EM_ANALISE', now)).toBe(false);
    expect(canEditReportMessage(msg, 'a', 'RESOLVIDO', now)).toBe(false);
    expect(canEditReportMessage({ ...msg, created_at: '2026-12-04T11:44:59Z' }, 'a', 'NOVO', now)).toBe(false);
    expect(canEditReportMessage({ ...msg, deleted_at: '2026-12-04T11:55:00Z' }, 'a', 'NOVO', now)).toBe(false);
  });

  it('builds filters: exact ID search, escaped text search, no reporter fields', () => {
    const p1: any[] = [];
    const id = '0b5b1f7e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
    expect(reportFilterSql(p1, 'NOVO', 'ALL', id)).toContain('r.id = $2::uuid');
    expect(p1).toEqual(['NOVO', id]);

    const p2: any[] = [];
    const sql = reportFilterSql(p2, 'ALL', 'WORK', '50%_off');
    expect(p2).toEqual(['WORK', '%50\\%\\_off%']);
    expect(sql).not.toMatch(/rep\.|username|email/);
  });
});
