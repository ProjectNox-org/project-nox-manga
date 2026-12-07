import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rejectQuery: null as null | ((err: Error) => void),
  connected: 0,
  ended: 0
}));

vi.mock('pg', () => ({
  Client: class {
    async connect() {
      state.connected++;
    }
    query() {
      return new Promise((_resolve, reject) => {
        state.rejectQuery = reject;
      });
    }
    async end() {
      state.ended++;
      state.rejectQuery?.(new Error('Connection terminated'));
    }
  },
  Pool: class {
    constructor() {}
    on() {}
    async query() {
      return { rows: [] };
    }
    async end() {}
  }
}));

import { executePostgresSql, withPostgresReadSession } from '../src/lib/server/postgres';

describe('Yugabyte session query cancellation', () => {
  it('cancels an in-flight query when the caller signal fires', async () => {
    const controller = new AbortController();
    const env = { HYPERDRIVE: { connectionString: 'postgres://test/db' } };
    const pending = withPostgresReadSession(env, (scoped) =>
      executePostgresSql('SELECT 1', [], scoped, controller.signal)
    );

    await vi.waitFor(() => expect(state.rejectQuery).not.toBeNull());
    controller.abort();

    await expect(pending).rejects.toThrow('Connection terminated');
    expect(state.ended).toBeGreaterThan(0);
  });

  it('rejects before opening a connection when the signal is already aborted', async () => {
    state.connected = 0;
    const controller = new AbortController();
    controller.abort();
    const env = { HYPERDRIVE: { connectionString: 'postgres://test/db' } };

    await expect(
      withPostgresReadSession(env, (scoped) => executePostgresSql('SELECT 1', [], scoped, controller.signal))
    ).rejects.toThrow('POSTGRES_QUERY_ABORTED');
    expect(state.connected).toBe(0);
  });
});
