import { describe, expect, it, vi } from 'vitest';

// B-005: a failed read must be named in unavailableParts instead of silently becoming zeros.
const seen: string[] = [];
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string) => {
    seen.push(sql);
    if (/importer_lite_tasks/.test(sql) && /RETRY/.test(sql)) throw new Error('canceling statement due to statement timeout');
    if (/importer_heartbeat|importer_runtime_state|key\s*=/.test(sql)) return { rows: [] };
    return { rows: [] };
  },
  withYugabyteReadSession: async (env: any, fn: any) => fn(env),
}));

import { loadSnapshot } from '../src/lib/server/importer-snapshot';

describe('importer snapshot reports what it could not read (B-005)', () => {
  it('lists failed queries and the missing heartbeat', async () => {
    const snap: any = await loadSnapshot({ locals: { user: { id: 'u' }, role: 'ADMIN' }, platform: { env: {} } }, { forceRefresh: true });
    expect(Array.isArray(snap.unavailableParts)).toBe(true);
    expect(snap.unavailableParts).toContain('heartbeat');
    expect(snap.unavailableParts.some((p: string) => p.endsWith('_tasks'))).toBe(true);
  });

  it('lists the upcoming queue in the order the Importer claims it (priority, then due time)', async () => {
    seen.length = 0;
    await loadSnapshot({ locals: { user: { id: 'u' }, role: 'ADMIN' }, platform: { env: {} } }, { forceRefresh: true });
    const ready = seen.find((q) => /state = 'READY'/.test(q) && /IMPORT_CHAPTER/.test(q));
    expect(ready).toMatch(/ORDER BY priority ASC, next_run_at ASC/);
  });

  it('counts cap/min only from Importer chapters, not panel or Scans publications (B-087)', async () => {
    seen.length = 0;
    await loadSnapshot({ locals: { user: { id: 'u' }, role: 'ADMIN' }, platform: { env: {} } }, { forceRefresh: true });
    const rate = seen.find((q) => /date_trunc\('minute', published_at\)/.test(q));
    expect(rate).toMatch(/lower\(origin\) = 'importer'/);
  });

  it('counts retries and blocked tasks over the whole queue, and says when it cannot (B-089)', async () => {
    seen.length = 0;
    const snap: any = await loadSnapshot({ locals: { user: { id: 'u' }, role: 'ADMIN' }, platform: { env: {} } }, { forceRefresh: true });
    const counts = seen.find((q) => /count\(\*\) FILTER \(WHERE state = 'RETRY_WAIT' AND \(reason IS NOT NULL OR attempts > 0\)\)/.test(q)); // B-092: scheduled monitoring tasks are not retries
    expect(counts).toMatch(/WHERE state IN \('RETRY_WAIT', 'BLOCKED'\)/);
    expect(counts).not.toMatch(/LIMIT/);
    // the mock fails every RETRY query: the counters become null instead of a list length
    expect(snap.counts.retry).toBeNull();
    expect(snap.counts.failed24h).toBeNull();
    expect(snap.unavailableParts).toContain('task_counts');
  });
});
