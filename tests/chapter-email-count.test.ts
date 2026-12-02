// T13: the chapter count helper is fail-closed. No database required.
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/server/yugabyte', () => ({ executeYugabyteSql: vi.fn() }));

import { executeYugabyteSql } from '../src/lib/server/yugabyte';
import { countChapterEmailStates, countChapterEmailRelayHealth } from '../src/lib/server/notifications';

const mock = vi.mocked(executeYugabyteSql);

describe('countChapterEmailStates', () => {
  it('rejects empty rows, malformed values, NULL and negatives', async () => {
    mock.mockResolvedValueOnce({ rows: [] } as any);
    expect(await countChapterEmailStates({})).toMatchObject({ error: true });

    mock.mockResolvedValueOnce({ rows: [{ failed: 'x', no_address: 1 }] } as any);
    expect(await countChapterEmailStates({})).toMatchObject({ error: true });

    mock.mockResolvedValueOnce({
      rows: [{ failed: null, no_address: 1, pending: 0, oldest_pending_seconds: 0 }]
    } as any);
    expect(await countChapterEmailStates({})).toMatchObject({ error: true });

    mock.mockResolvedValueOnce({
      rows: [{ failed: -1, no_address: 0, pending: 0, oldest_pending_seconds: 0 }]
    } as any);
    expect(await countChapterEmailStates({})).toMatchObject({ error: true });

    mock.mockResolvedValueOnce({
      rows: [{ failed: 1.5, no_address: 0, pending: 0, oldest_pending_seconds: 0 }]
    } as any);
    expect(await countChapterEmailStates({})).toMatchObject({ error: true });
  });

  it('accepts integer strings and reports no error', async () => {
    mock.mockResolvedValueOnce({
      rows: [{ failed: '0', no_address: '2', pending: '1', oldest_pending_seconds: '30' }]
    } as any);
    expect(await countChapterEmailStates({})).toEqual({
      failed: 0, noAddress: 2, pending: 1, oldestPendingSeconds: 30, error: false
    });
  });

  it('fails closed when the query throws', async () => {
    mock.mockRejectedValueOnce(new Error('permission denied'));
    expect(await countChapterEmailStates({})).toMatchObject({ error: true });
  });
});

describe('countChapterEmailRelayHealth', () => {
  it('rejects malformed SQLSTATE on an unhealthy relay', async () => {
    mock.mockResolvedValueOnce({ rows: [{ ok: false, last_sqlstate: 'boom', since: null }] } as any);
    expect(await countChapterEmailRelayHealth({})).toMatchObject({ error: true, ok: false });
  });

  it('returns ok with a five-character SQLSTATE when unhealthy', async () => {
    mock.mockResolvedValueOnce({
      rows: [{ ok: false, last_sqlstate: '42883', since: '2026-12-01T00:00:00Z' }]
    } as any);
    expect(await countChapterEmailRelayHealth({})).toEqual({
      ok: false, lastSqlstate: '42883', since: '2026-12-01T00:00:00Z', error: false
    });
  });
});
