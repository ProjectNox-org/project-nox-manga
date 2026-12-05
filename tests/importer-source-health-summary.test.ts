import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/yugabyte', () => ({ executeYugabyteSql: vi.fn(), withYugabyteReadSession: vi.fn() }));

import { summarizeSourceHealth } from '../src/lib/server/importer-snapshot';

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const FUTURE = '2026-12-03T13:00:00.000Z';
const PAST = '2026-12-03T11:00:00.000Z';

const repeat = (n: number, row: Record<string, unknown>) => Array.from({ length: n }, () => ({ ...row }));

describe('summarizeSourceHealth', () => {
  it('matches the real PG18 distribution of 2026-12-03', () => {
    const rows = [
      ...repeat(37, { enabled: true, status: 'ACTIVE', health_state: 'HEALTHY' }),
      ...repeat(21, { enabled: true, status: 'ACTIVE', health_state: 'DEGRADED' }),
      ...repeat(4, { enabled: true, status: 'COOLDOWN', health_state: 'DEGRADED', cooldown_until: FUTURE }),
      ...repeat(16, { enabled: false, status: 'DISABLED' }),
      ...repeat(1, { enabled: false, status: 'PAUSED' }),
    ];

    expect(summarizeSourceHealth(rows, NOW)).toEqual({
      enabled: 62,
      healthy: 37,
      degraded: 21,
      rateLimited: 0,
      broken: 0,
      cooldown: 4,
      blocked: 0,
      unmeasured: 0,
      operational: 58,
      notEnabled: 17,
    });
  });

  it('classifies an ACTIVE source without health_state as unmeasured', () => {
    const summary = summarizeSourceHealth([{ enabled: true, status: 'ACTIVE' }], NOW);
    expect(summary.unmeasured).toBe(1);
    expect(summary.operational).toBe(0);
  });

  it('treats an expired cooldown_until on a HEALTHY source as healthy', () => {
    const summary = summarizeSourceHealth(
      [{ enabled: true, status: 'ACTIVE', health_state: 'HEALTHY', cooldown_until: PAST }],
      NOW,
    );
    expect(summary.healthy).toBe(1);
    expect(summary.cooldown).toBe(0);
  });

  it('returns all zeros for an empty list', () => {
    expect(summarizeSourceHealth([], NOW)).toEqual({
      enabled: 0,
      healthy: 0,
      degraded: 0,
      rateLimited: 0,
      broken: 0,
      cooldown: 0,
      blocked: 0,
      unmeasured: 0,
      operational: 0,
      notEnabled: 0,
    });
  });
});

describe('ysql_sources query matches the production lite schema (B-004 root cause)', () => {
  it('only references columns that exist in importer_lite_source_health on PG18', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../src/lib/server/importer-snapshot.ts', import.meta.url), 'utf8');
    const start = src.indexOf("'ysql_sources'");
    const sql = src.slice(start, src.indexOf('`,', start));
    // Columns of public.importer_lite_source_health from `pg_dump --schema-only` of PG18 (2026-12-03).
    const realColumns = new Set(['source', 'health', 'cooldown_until', 'consecutive_failures', 'last_error', 'updated_at']);
    const used = [...sql.matchAll(/\bh\.([a-z_]+)/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((c) => !realColumns.has(c))).toEqual([]);
  });
});
