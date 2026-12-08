import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(),
  withPostgresReadSession: vi.fn(async (_env: any, fn: any) => fn(_env)),
  loadYsqlImporterHeartbeat: vi.fn().mockResolvedValue(null)
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  withPostgresReadSession: mocks.withPostgresReadSession
}));

vi.mock('$lib/server/importer-snapshot', () => ({
  loadYsqlImporterHeartbeat: mocks.loadYsqlImporterHeartbeat
}));

describe('admin dashboard evidence and request coalescing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function context(id = 'owner') {
    return {
      locals: { user: { id }, role: 'ADMIN' },
      platform: { env: {} }
    };
  }

  it('coalesces simultaneous loads via single-flight while keeping sequential refreshes live', async () => {
    vi.resetModules();
    mocks.executePostgresSql.mockImplementation(async (sql: string) => {
      if (sql.includes('public.works')) return { rows: [{ cnt: 7 }] };
      return { rows: [] };
    });

    const { load } = await import('../src/routes/admin/+page.server');
    const ctx = context();
    const [a, b] = await Promise.all([load(ctx as any), load(ctx as any)]);
    expect(a).toEqual(b);
    expect(a.works).toBe(7);
    const firstCallCount = mocks.executePostgresSql.mock.calls.length;
    await load(ctx as any);
    // Sequential navigation reloads live metrics rather than returning stale cached counts
    expect(mocks.executePostgresSql.mock.calls.length).toBe(firstCallCount * 2);
  });

  it('does not expose a cached staff snapshot to an unauthorized user', async () => {
    vi.resetModules();
    const { load } = await import('../src/routes/admin/+page.server');
    const ctx = context();
    await load(ctx as any);
    await expect(load({ locals: { ...ctx.locals, role: 'USER' } } as any)).rejects.toMatchObject({ status: 403 });
  });

  it('shows exact published and draft counts, never the pg_class estimate or the capped draft list (02-001, 02-003)', async () => {
    vi.resetModules();
    mocks.executePostgresSql.mockImplementation(async (sql: string) => {
      if (sql.includes('FILTER (WHERE published_at IS NOT NULL)')) return { rows: [{ published: 379748, drafts: 15 }] };
      if (sql.includes('pg_class')) return { rows: [{ est: 395095 }] };
      return { rows: [] };
    });
    const { load } = await import('../src/routes/admin/+page.server');
    const data: any = await load(context('counts') as any);
    expect(data.chapters).toBe(379748);
    expect(data.draftsCount).toBe(15);
  });

  it('shows unavailable metrics as null and does not cache a failed snapshot (02-023)', async () => {
    vi.resetModules();
    mocks.executePostgresSql.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.tags')) throw new Error('canceling statement due to statement timeout');
      if (/^SELECT COUNT\(\*\)::int AS cnt, .* FROM public\.works$/.test(sql.trim())) return { rows: [{ cnt: 671, published: 600 }] };
      return { rows: [] };
    });
    const { load } = await import('../src/routes/admin/+page.server');
    const ctx = { locals: { user: { id: 'fail' }, role: 'MODERATOR' }, platform: { env: {} } };
    const first: any = await load(ctx as any);
    expect(first.metricsUnavailable).toBe(true);
    expect(first.tagsCount).toBeNull();
    expect(first.works).toBe(671);
    expect(first.worksPublished).toBe(600);
    const calls = mocks.executePostgresSql.mock.calls.length;
    await load(ctx as any);
    expect(mocks.executePostgresSql.mock.calls.length).toBeGreaterThan(calls);
  });

  it('does not return fields that would override the layout sidebar badges', async () => {
    vi.resetModules();
    mocks.executePostgresSql.mockResolvedValue({ rows: [] });
    const { load } = await import('../src/routes/admin/+page.server');
    const data: any = await load(context('keys') as any);
    expect(data).not.toHaveProperty('pendingReportsCount');
    expect(mocks.executePostgresSql.mock.calls.some(([sql]: any[]) => String(sql).includes('public.reports'))).toBe(false);
  });
});
