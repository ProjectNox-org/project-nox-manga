import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  queryCalls: 0,
  releases: [] as boolean[],
  connectDelayMs: 0,
  resolveWith: null as null | { rows: any[]; rowCount: number },
  rejectQuery: null as null | ((err: Error) => void),
  destroyed: 0,
  errorListeners: 0
}));

vi.mock('pg', () => ({
  Client: class {
    async connect() {}
    async query() {
      return { rows: [] };
    }
    async end() {}
  },
  Pool: class {
    // pg reuses the same Client instance across pool.checkouts.
    private client = {
      connection: {
        stream: {
          destroy(err: Error) {
            state.destroyed++;
            state.rejectQuery?.(err);
          }
        }
      },
      on(event: string) {
        if (event === 'error') state.errorListeners++;
      },
      removeListener(event: string) {
        if (event === 'error') state.errorListeners--;
      },
      async query() {
        state.queryCalls++;
        if (state.resolveWith) return state.resolveWith;
        return new Promise((_resolve, reject) => {
          state.rejectQuery = reject;
        });
      },
      release(broken = false) {
        state.releases.push(broken);
      }
    };
    constructor() {}
    on() {}
    async end() {}
    async connect() {
      if (state.connectDelayMs) await new Promise((resolve) => setTimeout(resolve, state.connectDelayMs));
      return this.client;
    }
  }
}));

import { executeYugabyteSql } from '../src/lib/server/yugabyte';

const env = { HYPERDRIVE: { connectionString: 'postgres://test/db' } };

beforeEach(() => {
  state.queryCalls = 0;
  state.releases = [];
  state.connectDelayMs = 0;
  state.resolveWith = null;
  state.rejectQuery = null;
  state.destroyed = 0;
  state.errorListeners = 0;
});

describe('Node shared pool abort handling', () => {
  it('aborts while waiting for a pooled connection without running a query', async () => {
    state.connectDelayMs = 200;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    await expect(executeYugabyteSql('SELECT 1', [], env, controller.signal)).rejects.toThrow('YUGABYTE_QUERY_ABORTED');
    expect(state.queryCalls).toBe(0);

    // The late pooled connection is returned, never used.
    await vi.waitFor(() => expect(state.releases).toHaveLength(1));
  });

  it('cancels an in-flight pooled query and discards the connection', async () => {
    const controller = new AbortController();
    const pending = executeYugabyteSql('SELECT pg_sleep(10)', [], env, controller.signal);

    await vi.waitFor(() => expect(state.queryCalls).toBe(1));
    controller.abort();

    await expect(pending).rejects.toThrow('YUGABYTE_QUERY_ABORTED');
    expect(state.destroyed).toBe(1);
    expect(state.releases).toEqual([true]);
  });

  it('returns the pooled connection healthy exactly once after a successful query', async () => {
    state.resolveWith = { rows: [{ ok: 1 }], rowCount: 1 };

    const res = await executeYugabyteSql('SELECT 1', [], env);

    expect(res.rows).toEqual([{ ok: 1 }]);
    expect(state.releases).toEqual([false]);
  });

  it('does not accumulate error listeners on a reused pooled client', async () => {
    state.resolveWith = { rows: [], rowCount: 0 };

    for (let i = 0; i < 3; i++) await executeYugabyteSql('SELECT 1', [], env);

    expect(state.queryCalls).toBe(3);
    expect(state.errorListeners).toBeLessThanOrEqual(1);
  });
});
