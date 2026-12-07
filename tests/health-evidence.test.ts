import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadYsqlImporterHeartbeat: vi.fn(),
  executePostgresSql: vi.fn(),
  withPostgresReadSession: vi.fn(async (_env: any, fn: any) => fn(_env))
}));

vi.mock('$lib/server/importer-snapshot', () => ({
  loadYsqlImporterHeartbeat: mocks.loadYsqlImporterHeartbeat
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  withPostgresReadSession: mocks.withPostgresReadSession
}));

describe('health requires evidence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // the page measures the public site with fetch: no real network in tests (site unreachable by default)
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
  });

  it('does not report healthy components or zero errors when telemetry is missing', async () => {
    vi.resetModules();
    mocks.loadYsqlImporterHeartbeat.mockResolvedValueOnce(null);
    mocks.executePostgresSql.mockResolvedValue({ rows: [] });

    const { load } = await import('../src/routes/admin/health/+page.server');
    const data = await load({
      locals: { user: { id: 'admin' }, role: 'ADMIN' },
      platform: { env: {} }
    } as any);

    // unreachable public site is a real outage, never "sem dados"
    expect(data.overall.status).toBe('CRITICO');
    expect(data.components.web.status).toBe('CRITICO');
    expect(data.components.web.details.Resposta).toBe('fetch failed');
    expect(data.components.mobile.status).toBe('CRITICO');
    expect(data.components.reader.status).toBe('SEM_DADOS');
    expect(data.components.database.status).toBe('SEM_DADOS');
    expect(data.components.importer.status).toBe('SEM_DADOS');
    expect(data.components.sources.status).toBe('SEM_DADOS');
    expect(data.components.readiness.status).toBe('SEM_DADOS');
  });

  it('marks an expired heartbeat as critical instead of RUNNING', async () => {
    vi.resetModules();
    mocks.loadYsqlImporterHeartbeat.mockResolvedValueOnce({
      telemetry: {
        created_at: new Date(Date.now() - 600000).toISOString(),
        rss_mb: 200,
        concurrency: 4,
        active_jobs: 3
      }
    });
    mocks.executePostgresSql.mockResolvedValue({ rows: [] });

    const { load } = await import('../src/routes/admin/health/+page.server');
    const data = await load({
      locals: { user: { id: 'admin' }, role: 'ADMIN' },
      platform: { env: {} }
    } as any);

    expect(data.components.importer.status).toBe('CRITICO');
    expect(data.overall.status).toBe('CRITICO');
  });

  const loadWith = async (connRow: any, hb: any = null) => {
    vi.resetModules();
    mocks.loadYsqlImporterHeartbeat.mockResolvedValueOnce(hb);
    mocks.executePostgresSql.mockImplementation(async (sql: string) =>
      sql.includes('max_connections') ? { rows: connRow ? [connRow] : [] } : { rows: [] },
    );
    const { load } = await import('../src/routes/admin/health/+page.server');
    return load({ locals: { user: { id: 'admin' }, role: 'ADMIN' }, platform: { env: {} } } as any);
  };

  it('uses the real connection budget (PG18 on 2026-12-03: 3 of 30-3) instead of a hard-coded 13 (B-001)', async () => {
    const data = await loadWith({ total_conn: 3, max_conn: 27, waiting_locks: 0, deadlocks: 0 });
    expect(data.components.database.status).toBe('BOM');
    expect(data.components.database.summary).toContain('3/27');
  });

  it('derives the database summary from its status instead of always saying "estáveis"', async () => {
    const data = await loadWith({ total_conn: 25, max_conn: 27, waiting_locks: 0, deadlocks: 0 });
    expect(data.components.database.status).toBe('CRITICO');
    expect(data.components.database.summary).toContain('quase esgotado');
    const locked = await loadWith({ total_conn: 3, max_conn: 27, waiting_locks: 2, deadlocks: 0 });
    expect(locked.components.database.status).toBe('ATENCAO');
    expect(locked.components.database.summary).toContain('2 lock(s)');
  });

  it('never pairs "Sem dados" with a stable trend, nor fabricates reader metrics (B-002, B-003)', async () => {
    const data = await loadWith({ total_conn: 3, max_conn: 27, waiting_locks: 0, deadlocks: 0 });
    for (const c of Object.values<any>(data.components)) {
      if (c.status === 'SEM_DADOS') expect(c.trend24h).not.toBe('Estável');
    }
    expect(data.overall.trend24h).toBe('Sem histórico');
    expect(data.components.reader.status).toBe('SEM_DADOS');
    expect(JSON.stringify(data.components.reader)).not.toContain('66ms');
    expect(data.overall.unmeasuredCount).toBeGreaterThan(0);
  });

  it('does not treat a heartbeat without timestamp as online', async () => {
    const data = await loadWith(null, { telemetry: { rss_mb: 200 } });
    expect(data.components.importer.status).toBe('SEM_DADOS');
    expect(data.components.importer.statusLabel).not.toBe('Online');
  });

  it('derives storage, sources, e-mail and session status from real aggregates, never claiming delivery (M10)', async () => {
    vi.resetModules();
    mocks.loadYsqlImporterHeartbeat.mockResolvedValueOnce(null);
    const recent = new Date(Date.now() - 5 * 60000).toISOString();
    const old = new Date(Date.now() - 90 * 60000).toISOString();
    mocks.executePostgresSql.mockImplementation(async (sql: string) =>
      sql.includes('storage_shards')
        ? {
            rows: [
              {
                storage: [
                  { pool: 'MANGA_STORAGE', shards: 3, unhealthy: 0, cooling: 0, max_error_rate: 0, last_success_at: recent },
                  { pool: 'STAFF_STORAGE', shards: 2, unhealthy: 2, cooling: 0, max_error_rate: 0, last_success_at: old }
                ],
                sources: { healthy: 4, degraded: 1, cooling: 1, updated_at: recent },
                emails: { sent24h: 3, failed24h: 1, pending: 2, oldest_pending: old, last_sent: recent },
                sessions: { active: 9, seen1h: 0, last_seen: old }
              }
            ]
          }
        : { rows: [] }
    );
    const { load } = await import('../src/routes/admin/health/+page.server');
    const data = await load({ locals: { user: { id: 'admin' }, role: 'ADMIN' }, platform: { env: {} } } as any);
    const c = data.components;
    expect(c.storage.status).toBe('CRITICO');
    expect(c.storage.summary).toContain('STAFF_STORAGE');
    expect(c.sources.status).toBe('ATENCAO');
    expect(c.emails.status).toBe('ATENCAO');
    expect(Object.keys(c.emails.details).join()).not.toMatch(/entreg/i);
    expect(c.emails.details['Observação']).toMatch(/não confirma entrega/);
    expect(c.auth.status).toBe('SEM_DADOS');
    expect(c.postgrest.status).toBe('BOM');
    expect(data.overall.status).toBe('CRITICO');
    expect(JSON.stringify(data)).not.toMatch(/bot_reference|channel_id|token|ip"/i);
  });
});

describe('health database saturation (B-045)', () => {
  it('uses the server max_connections instead of a fixed pool size', async () => {
    vi.resetModules();
    mocks.loadYsqlImporterHeartbeat.mockResolvedValueOnce(null);
    mocks.executePostgresSql.mockImplementation(async (sql: string) =>
      /pg_stat_activity/.test(sql) ? { rows: [{ total_conn: 13, active_conn: 2, max_conn: 30 }] } : { rows: [] }
    );
    const { load } = await import('../src/routes/admin/health/+page.server');
    const data = await load({ locals: { user: { id: 'admin' }, role: 'ADMIN' }, platform: { env: {} } } as any);
    expect(data.components.database.details['Conexões']).toBe('13 / 30');
    expect(data.components.database.status).toBe('BOM');
  });

  it('rates web and mobile from a real response time', async () => {
    vi.resetModules();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    mocks.loadYsqlImporterHeartbeat.mockResolvedValueOnce(null);
    mocks.executePostgresSql.mockResolvedValue({ rows: [] });
    const { load } = await import('../src/routes/admin/health/+page.server');
    const data = await load({ locals: { user: { id: 'admin' }, role: 'ADMIN' }, platform: { env: {} } } as any);
    expect(data.components.web.status).toBe('BOM');
    expect(data.components.mobile.status).toBe('BOM');
    expect(data.components.web.details.Resposta).toBe('HTTP 200');
  });
});
