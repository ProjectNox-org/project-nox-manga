import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$env/dynamic/public', () => ({ env: {} }));

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('pg', () => {
  class MockPool {
    query = (...args: any[]) => query(...args);
    end = vi.fn().mockResolvedValue(undefined);
    on = vi.fn();
    connect = vi.fn(async () => new MockClient());
  }
  class MockClient {
    connect = vi.fn().mockResolvedValue(undefined);
    query = (...args: any[]) => query(...args);
    release = vi.fn();
    end = vi.fn().mockResolvedValue(undefined);
  }
  return { Client: MockClient, Pool: MockPool };
});

import { fetchCatalogFromPostgres, searchWorksFromPostgres } from '../src/lib/server/postgres';
import { GET as getWorks } from '../src/routes/api/v1/[...path]/+server';

describe('Yugabyte alias search', () => {
  beforeEach(() => query.mockReset());

  it('searches the authoritative alias index with parameterized filters and stable pagination', async () => {
    query.mockResolvedValue({
      rows: [{ id: 'work-1', title: 'Solo Leveling', aliases: ['나 혼자만 레벨업'], total_count: 1 }],
      rowCount: 1
    });

    const result = await searchWorksFromPostgres('나 혼자만 레벨업', {
      limit: 20, offset: 20, sort: 'titulo', kind: 'MANHWA', tag: 'action'
    }, { HYPERDRIVE: { connectionString: 'postgres://test' } });

    expect(result.works).toEqual([{ id: 'work-1', title: 'Solo Leveling', aliases: ['나 혼자만 레벨업'] }]);
    expect(result.total).toBe(1);
    expect((result as typeof result & { hasMore?: boolean }).hasMore).toBe(false);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain('works.search_text ILIKE $1');
    expect(sql).toContain('matched AS MATERIALIZED');
    expect(sql).toContain('JOIN works ON works.id = paged.id');
    expect(sql).toContain('wt.work_id=works.id');
    expect(sql).toContain('ORDER BY title ASC, id ASC');
    // B-009: the anchor word is bound as a parameter, never inlined into the SQL text.
    expect(sql).toContain('works.search_text ILIKE $');
    expect(sql).not.toContain("'%혼자만%'");
    expect(params).toContain('%나 혼자만 레벨업%');
    expect(params).toContain('MANHWA');
    expect(params).toContain('action');
    expect(params).toContain('%혼자만%');
    // B-042: every bound parameter $1..$n is referenced in SQL.
    const refs = new Set([...sql.matchAll(/\$(\d+)/g)].map((m: RegExpMatchArray) => Number(m[1])));
    expect([...refs].sort((a, b) => a - b)).toEqual(params.map((_: unknown, i: number) => i + 1));
  });

  it('does not turn wildcard input into an unbounded match', async () => {
    const result = await searchWorksFromPostgres(' %_\\ ', { limit: 20, offset: 0 }, {});
    expect(result).toEqual({ works: [], total: 0, hasMore: false });
    expect(query).not.toHaveBeenCalled();
  });

  it('uses a limit-plus-one page for public filtered SSR without a distributed total count', async () => {
    query.mockResolvedValue({
      rows: [
        { id: 'work-1', title: 'First' },
        { id: 'work-2', title: 'Second' }
      ],
      rowCount: 2
    });

    const result = await fetchCatalogFromPostgres({ tag: 'action', limit: 1, offset: 0, includeTotal: false }, {
      HYPERDRIVE: { connectionString: 'postgres://test' }
    });

    expect(result).toEqual({ works: [{ id: 'work-1', title: 'First' }], total: 1, hasMore: true });
    const [sql, params] = query.mock.calls[0];
    expect(sql).not.toContain('COUNT(*) OVER()');
    expect(sql).toContain('WITH matched AS MATERIALIZED');
    expect(sql).toContain('works.id = ANY(ARRAY(');
    expect(sql).toContain('JOIN works ON works.id = paged.id');
    expect(params).toEqual(['action', 2, 0]);
  });

  it('does not issue a published-work count for an unfiltered page without a total', async () => {
    query.mockResolvedValue({ rows: [{ id: 'one' }, { id: 'two' }], rowCount: 2 });
    const result = await fetchCatalogFromPostgres({ limit: 1, includeTotal: false }, {
      HYPERDRIVE: { connectionString: 'postgres://test' }
    });
    expect(result).toEqual({ works: [{ id: 'one' }], total: 1, hasMore: true });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([2, 0]);
  });

  it('falls back to persisted title and aliases when the derived search index is stale', async () => {
    query.mockResolvedValueOnce({ rows: [], rowCount: 0 }).mockResolvedValueOnce({
      rows: [{ id: 'work-2', slug: 'cheer-love', title: 'Cheer Love!', aliases: ['Viva o Amor!'], total_count: 1 }],
      rowCount: 1
    });

    const result = await searchWorksFromPostgres('Viva o Amor!', {
      limit: 20, offset: 0
    }, { HYPERDRIVE: { connectionString: 'postgres://test' } });

    expect(result).toEqual({
      works: [{ id: 'work-2', slug: 'cheer-love', title: 'Cheer Love!', aliases: ['Viva o Amor!'] }],
      total: 1,
      hasMore: false
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][0]).toContain('search_text ILIKE $1');
    expect(query.mock.calls[1][0]).toContain('WITH matched AS MATERIALIZED');
    expect(query.mock.calls[1][0]).toContain('SELECT works.id, works.updated_at');
    expect(query.mock.calls[1][0]).toContain('JOIN works ON works.id = paged.id');
    expect(query.mock.calls[1][0]).toContain('works.title ILIKE $1');
    expect(query.mock.calls[1][0]).toContain('unnest(COALESCE(works.aliases');
    const stage2Where = query.mock.calls[1][0].split('FROM works\n          WHERE ')[1].split('), paged AS MATERIALIZED')[0];
    expect(stage2Where).not.toContain('works.author');
    expect(stage2Where).not.toContain('works.artist');
    expect(query.mock.calls[1][0]).not.toContain('COALESCE(works.search_text');
    // B-042: pg rejects a sent parameter the SQL never references ("could not
    // determine data type of parameter $N"), so each call binds exactly $1..$n.
    for (const [sql, params] of query.mock.calls) {
      const refs = new Set([...sql.matchAll(/\$(\d+)/g)].map((m: RegExpMatchArray) => Number(m[1])));
      expect([...refs].sort((a, b) => a - b)).toEqual(params.map((_: unknown, i: number) => i + 1));
    }
  });

  it('serves public API alias searches from the authoritative catalog', async () => {
    query.mockResolvedValue({
      rows: [{ id: 'work-1', slug: 'solo-leveling', title: 'Solo Leveling', aliases: ['나 혼자만 레벨업'], total_count: 1 }],
      rowCount: 1
    });
    const supabaseQuery = {
      select: vi.fn(function (this: any) { return this; }),
      eq: vi.fn(function (this: any) { return this; }),
      ilike: vi.fn(function (this: any) { return this; }),
      order: vi.fn(function (this: any) { return this; }),
      range: vi.fn(function (this: any) { return this; })
    };
    const db = { from: vi.fn(() => supabaseQuery) };
    const response = await getWorks({
      locals: { db },
      params: { path: 'works' },
      url: new URL('https://nox.test/api/v1/works?q=%EB%82%98%20%ED%98%BC%EC%9E%90%EB%A7%8C%20%EB%A0%88%EB%B2%A8%EC%97%85'),
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://test' } } }
    } as any);

    expect(response.status).toBe(200);
    expect((await response.json()).data[0]).toMatchObject({ title: 'Solo Leveling', aliases: ['나 혼자만 레벨업'] });
    expect(query).toHaveBeenCalled();
  });
});
