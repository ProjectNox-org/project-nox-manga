import { describe, expect, it, vi } from 'vitest';

// B-086: fields the heartbeat does not report stay null; a heartbeat without observedAt is not "alive now".
const heartbeat = { adaptiveAdmission: { reason: 'cap 4', effectiveCap: 4 }, memoryPressure: { rssMiB: 512.4 }, liveness: {} };
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string) =>
    /importer_heartbeat/.test(sql) ? { rows: [{ value: JSON.stringify(heartbeat) }] } : { rows: [] },
  withYugabyteReadSession: async (env: any, fn: any) => fn(env),
}));

import { loadSnapshot } from '../src/lib/server/importer-snapshot';

describe('importer snapshot does not fabricate telemetry (B-086)', () => {
  it('keeps unreported values null and reported ones as sent', async () => {
    const snap: any = await loadSnapshot({ locals: { user: { id: 'u' }, role: 'ADMIN' }, platform: { env: {} } }, { forceRefresh: true });
    expect(snap.telemetry.created_at).toBeNull();
    expect(snap.telemetry.event_loop_lag_ms).toBeNull();
    expect(snap.telemetry.heap_used_mb).toBeNull();
    expect(snap.telemetry.rss_mb).toBe(512);
    expect(snap.telemetry.concurrency).toBe(4);
    expect(snap.adaptiveCapacity.state).toBeNull();
    expect(snap.adaptiveCapacity.pressureScore).toBeNull();
    expect(snap.adaptiveCapacity.siteHealth).toBeNull();
    expect(snap.adaptiveCapacity.reason).toBe('cap 4');
  });
});
