import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sql } = vi.hoisted(() => ({ sql: vi.fn() }));
vi.mock('$lib/server/postgres', () => ({ executePostgresSql: sql }));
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
    expect(sql.mock.calls[1][0]).toContain('ORDER BY w.updated_at DESC, w.id DESC');
  });

  it('falls back to similar spellings only when the exact search finds nothing', async () => {
    answer([0, 4]);
    const r = await run('?q=regresion');
    expect(r).toMatchObject({ fuzzy: true, total: 4, listFailed: false });
    expect(sql.mock.calls[2][0]).toContain('<% w.search_text');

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

  it('applies work status, +18 rule, explicit order and source id lookup', async () => {
    answer([2]);
    await run('?q=47246&situacao=completed&idade=adulto&ordem=az');
    const [countSql, countParams] = sql.mock.calls[0];
    expect(countSql).toContain('w.status = $1');
    expect(countParams[0]).toBe('COMPLETED');
    expect(countSql).toContain("content_rating"); // workIsAdultSql, same rule as the site
    expect(countSql).toContain('m.source_work_id = $3 OR m.source_slug = $3');
    expect(countParams[2]).toBe('47246');
    expect(sql.mock.calls[1][0]).toContain('ORDER BY w.title COLLATE "pt-BR-x-icu" ASC, w.id ASC');
  });

  it('ignores unknown filter values instead of passing them to SQL', async () => {
    answer([1]);
    const r = await run("?situacao=x';drop&idade=foo&ordem=bar");
    expect(r).toMatchObject({ selectedSituacao: 'ALL', selectedIdade: 'ALL', selectedOrdem: '' });
    expect(sql.mock.calls[0][1]).toEqual([]);
  });

  it('reports a failed query instead of an empty catalog (B-056)', async () => {
    sql.mockImplementation(() => Promise.reject(new Error('connection timeout')));
    const r = await run('');
    expect(r).toMatchObject({ listFailed: true, total: null, works: [] });
  });
});
