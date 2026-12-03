import { describe, expect, it, vi } from 'vitest';

// B-005: a failed read must be named in unavailableParts instead of silently becoming zeros.
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string) => {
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
});
