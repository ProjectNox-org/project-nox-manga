import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sql } = vi.hoisted(() => ({ sql: vi.fn() }));
vi.mock('$lib/server/yugabyte', () => ({ executeYugabyteSql: sql }));
// admin-cache bypasses its cache in the test runtime, so every load really queries.

import { load } from '../src/routes/admin/obras/+page.server';

const run = (q: string) => load({ url: new URL('http://x/admin/obras' + q), platform: {} } as any) as Promise<any>;
// count queries answer with cnt, page queries with rows
const answer = (counts: number[]) => {
  sql.mockImplementation(async (text: string, params: unknown[]) => {
    // Postgres rejects a sent parameter the query never references ("could not determine data type").
    params.forEach((_, i) => expect(text, `param $${i + 1} unused`).toMatch(new RegExp(`\\$${i + 1}(?!\\d)`)));
    return text.includes('COUNT(*)') ? { rows: [{ cnt: counts.shift() ?? 0 }] } : { rows: [] };
  });
};

describe('admin works list', () => {
  beforeEach(() => {
    sql.mockReset(); // braces: a function returned from beforeEach becomes a cleanup hook
  });

  it('orders by updated_at with id as tie-break so pages are stable', async () => {
    answer([30]);
    await run('');
    expect(sql.mock.calls[1][0]).toContain('ORDER BY updated_at DESC, id DESC');
  });

  it('falls back to similar spellings only when the exact search finds nothing', async () => {
    answer([0, 4]);
    const r = await run('?q=regresion');
    expect(r).toMatchObject({ fuzzy: true, total: 4, listFailed: false });
    expect(sql.mock.calls[2][0]).toContain('<% search_text');

    sql.mockReset();
    answer([7]);
    expect(await run('?q=regresion')).toMatchObject({ fuzzy: false, total: 7 });
    expect(sql.mock.calls.some(([t]) => t.includes('<%'))).toBe(false);
  });

  it('does not guess for searches shorter than 4 characters', async () => {
    answer([0]);
    expect(await run('?q=abc')).toMatchObject({ fuzzy: false, total: 0 });
    expect(sql).toHaveBeenCalledTimes(2);
  });

  it('reports a failed query instead of an empty catalog (B-056)', async () => {
    sql.mockImplementation(() => Promise.reject(new Error('connection timeout')));
    const r = await run('');
    expect(r).toMatchObject({ listFailed: true, total: null, works: [] });
  });
});
