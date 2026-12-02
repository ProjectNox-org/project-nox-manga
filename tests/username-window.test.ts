import { describe, expect, it, vi } from 'vitest';
import {
  claimHandleForChange,
  claimHandleForSignup,
  USERNAME_WRITE_LOCK_KEY
} from '../src/lib/server/username-window';

type Row = Record<string, any>;

interface ClientOptions {
  current?: string | null;
  history?: Row | null;
  lastChange?: string | null;
  memberError?: any;
  authError?: any;
}

function fakeClient(options: ClientOptions = {}) {
  const calls: { sql: string; params: any[] }[] = [];
  const query = vi.fn(async (sql: string, params: any[] = []) => {
    calls.push({ sql, params });
    if (/SET LOCAL lock_timeout/.test(sql)) return { rows: [] };
    if (/pg_advisory_xact_lock/.test(sql)) return { rows: [] };
    if (/clock_timestamp\(\) AS at/.test(sql)) return { rows: [{ at: '2026-06-01T12:00:00.000Z' }] };
    if (/SELECT username FROM public\.members WHERE id=\$1/.test(sql)) {
      const value = options.current === undefined ? 'alice' : options.current;
      return { rows: value ? [{ username: value }] : [] };
    }
    if (/FROM public\.member_username_history[\s\S]*WHERE old_username=\$1/.test(sql)) {
      return { rows: options.history ? [options.history] : [] };
    }
    if (/max\(changed_at\)/.test(sql)) return { rows: [{ last_change: options.lastChange ?? null }] };
    if (/INSERT INTO auth\.users/.test(sql)) {
      if (options.authError) throw options.authError;
      return { rows: [] };
    }
    if (/UPDATE public\.members SET username/.test(sql)) {
      if (options.memberError) throw options.memberError;
      return { rows: [] };
    }
    if (/INSERT INTO public\.members/.test(sql)) {
      if (options.memberError) throw options.memberError;
      return { rows: [] };
    }
    return { rows: [] };
  });
  return { calls, query };
}

const sqlOf = (client: ReturnType<typeof fakeClient>) => client.calls.map((call) => call.sql);

describe('username write protocol', () => {
  it('takes the global lock before reading and the clock after it', async () => {
    const client = fakeClient();
    await claimHandleForChange(client as any, { userId: 'u1', newHandle: 'bob' });

    const sql = sqlOf(client);
    expect(sql[0]).toMatch(/SET LOCAL lock_timeout/);
    expect(sql[1]).toMatch(/pg_advisory_xact_lock\(\$1\)/);
    expect(client.calls[1].params).toEqual([USERNAME_WRITE_LOCK_KEY]);
    expect(sql[2]).toMatch(/clock_timestamp\(\) AS at/);

    const clockIndex = sql.findIndex((statement) => /clock_timestamp\(\) AS at/.test(statement));
    const firstReadIndex = sql.findIndex((statement) => /FROM public\.members WHERE id/.test(statement));
    expect(clockIndex).toBeLessThan(firstReadIndex);
  });

  it('lets the owner recover their own live reservation and consumes the exception', async () => {
    const client = fakeClient({
      history: { user_id: 'u1', reserved_until: '2026-06-02T12:00:00.000Z', reclaimed_at: null, superseded_at: null },
      lastChange: '2026-05-31T12:00:00.000Z'
    });

    await expect(claimHandleForChange(client as any, { userId: 'u1', newHandle: 'bob' })).resolves.toEqual({ username: 'bob' });

    const sql = sqlOf(client);
    expect(sql.some((statement) => /SET reclaimed_at=\$1/.test(statement))).toBe(true);
    expect(client.calls.some((call) => /SET reclaimed_at=\$1/.test(call.sql) && call.params[2] === 'u1')).toBe(true);
    const ledger = client.calls.find((call) => /INSERT INTO public\.member_username_changes/.test(call.sql));
    expect(ledger?.params).toEqual(['u1', 'alice', 'bob', '2026-06-01T12:00:00.000Z', true]);
    // The handle being left is recorded as already consumed, so ping-pong is denied.
    const leaving = client.calls.find((call) => /INSERT INTO public\.member_username_history/.test(call.sql));
    expect(leaving?.params[3]).toBe('2026-06-01T12:00:00.000Z');
  });

  it('blocks a third party while the previous owner reservation is open', async () => {
    const client = fakeClient({
      history: { user_id: 'u2', reserved_until: '2026-06-02T12:00:00.000Z', reclaimed_at: null, superseded_at: null }
    });

    await expect(claimHandleForChange(client as any, { userId: 'u1', newHandle: 'bob' })).rejects.toMatchObject({
      code: 'RESERVED',
      until: '2026-06-02T12:00:00.000Z'
    });
  });

  it('denies an immediate ping-pong after a recovery through the per-user cooldown', async () => {
    const client = fakeClient({
      history: { user_id: 'u1', reserved_until: '2026-06-03T12:00:00.000Z', reclaimed_at: '2026-06-01T11:59:00.000Z', superseded_at: null },
      lastChange: '2026-06-01T11:59:00.000Z'
    });

    await expect(claimHandleForChange(client as any, { userId: 'u1', newHandle: 'bob' })).rejects.toMatchObject({
      code: 'COOLDOWN',
      until: '2026-07-01T11:59:00.000Z'
    });
  });

  it('rejects a no-op change with SAME', async () => {
    const client = fakeClient({ current: 'bob' });
    await expect(claimHandleForChange(client as any, { userId: 'u1', newHandle: 'bob' })).rejects.toMatchObject({
      code: 'SAME'
    });
  });

  it('maps a unique violation on the member write to TAKEN', async () => {
    const client = fakeClient({ memberError: { code: '23505' } });
    await expect(claimHandleForChange(client as any, { userId: 'u1', newHandle: 'bob' })).rejects.toMatchObject({
      code: 'TAKEN'
    });
  });

  it('signs up atomically through the same lock and ledger', async () => {
    const client = fakeClient();
    await expect(
      claimHandleForSignup(client as any, {
        userId: 'u1',
        handle: 'Bob',
        email: 'bob@example.com',
        password: 'secret',
        displayName: 'Bob'
      })
    ).resolves.toEqual({ username: 'bob' });

    const sql = sqlOf(client);
    expect(sql[1]).toMatch(/pg_advisory_xact_lock/);
    expect(client.calls.some((call) => /INSERT INTO auth\.users/.test(call.sql))).toBe(true);
    // A signup is not a change, so it must not anchor a 30-day cooldown.
    expect(client.calls.some((call) => /INSERT INTO public\.member_username_changes/.test(call.sql))).toBe(false);
    expect(client.calls.some((call) => /INSERT INTO public\.members/.test(call.sql))).toBe(true);
    expect(client.calls.some((call) => /INSERT INTO public\.access_roles/.test(call.sql))).toBe(true);
  });

  it('rejects a change when the member row is missing instead of writing orphans', async () => {
    const client = fakeClient({ current: null });
    await expect(claimHandleForChange(client as any, { userId: 'ghost', newHandle: 'bob' })).rejects.toMatchObject({
      code: 'UNAVAILABLE'
    });
    expect(client.calls.some((call) => /INSERT INTO public\.member_username_history/.test(call.sql))).toBe(false);
    expect(client.calls.some((call) => /INSERT INTO public\.member_username_changes/.test(call.sql))).toBe(false);
  });

  it('maps the identity trigger 23505 to TAKEN but keeps e-mail collisions distinct', async () => {
    const handleClient = fakeClient({ authError: { code: '23505', constraint: 'members_username_lower_unique' } });
    await expect(
      claimHandleForSignup(handleClient as any, {
        userId: 'u1',
        handle: 'bob',
        email: 'bob@example.com',
        password: 'secret',
        displayName: 'Bob'
      })
    ).rejects.toMatchObject({ code: 'TAKEN' });

    const emailClient = fakeClient({ authError: { code: '23505', constraint: 'auth_users_email_lower_unique' } });
    await expect(
      claimHandleForSignup(emailClient as any, {
        userId: 'u1',
        handle: 'bob',
        email: 'bob@example.com',
        password: 'secret',
        displayName: 'Bob'
      })
    ).rejects.toMatchObject({ code: '23505' });
  });
});
