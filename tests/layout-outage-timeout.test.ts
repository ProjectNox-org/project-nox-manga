import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  signals: [] as Array<AbortSignal | undefined>
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.execute
}));

import { load } from '../src/routes/+layout.server';

const hanging = (signal?: AbortSignal) =>
  new Promise((_resolve, reject) => {
    if (!signal) return;
    const abort = () => reject(new Error('aborted'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });

const baseEvent = (locals: Record<string, unknown>) =>
  ({
    locals,
    url: new URL('https://nox.invalid/logout-local'),
    cookies: { get: () => undefined },
    platform: { env: {} }
  }) as any;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  mocks.signals = [];
});

describe('layout response while the database hangs', () => {
  it('returns bounded display data and cancels the pending query', async () => {
    mocks.execute.mockImplementation((_sql: string, _params: unknown[], _env: unknown, signal?: AbortSignal) => {
      mocks.signals.push(signal);
      return hanging(signal);
    });

    const started = Date.now();
    const data = await load(baseEvent({ user: null, sessionCache: null, authState: 'AUTH_ERROR', role: null }));

    expect(Date.now() - started).toBeLessThan(4_000);
    expect(data.user).toBeNull();
    expect(data.authState).toBe('AUTH_ERROR');
    expect(data.profile).toBeNull();
    expect(Array.isArray(data.customFrames)).toBe(true);
    expect(mocks.signals.length).toBeGreaterThan(0);
    expect(mocks.signals.every((signal) => signal?.aborted)).toBe(true);
  });

  it('does not abort a shared flight while another request still waits', async () => {
    mocks.execute.mockImplementation((_sql: string, _params: unknown[], _env: unknown, signal?: AbortSignal) => {
      mocks.signals.push(signal);
      return hanging(signal);
    });
    const event = { user: null, sessionCache: null, authState: 'AUTH_ERROR', role: null };

    const first = load(baseEvent(event));
    await delay(900);
    const second = load(baseEvent(event));

    await first;
    // one shared flight per layout query (frames, settings): the second request reuses them
    const flights = mocks.signals.length;
    expect(flights).toBeGreaterThan(0);
    expect(mocks.signals.some((signal) => signal?.aborted)).toBe(false);

    await second;
    expect(mocks.signals).toHaveLength(flights);
    expect(mocks.signals.every((signal) => signal?.aborted)).toBe(true);
  });

  it('hydrates the fallback profile when locals.user exists without sessionCache', async () => {
    mocks.execute.mockImplementation((sql: string) => {
      if (sql.includes('FROM members')) {
        return Promise.resolve({
          rows: [{ id: 'user-1', display_name: 'Nox Reader', username: 'nox', avatar_id: null, role: 'LEITOR' }]
        });
      }
      if (sql.includes('notifications')) return Promise.resolve({ rows: [{ count: '4' }] });
      if (sql.includes('scan_members')) {
        return Promise.resolve({
          rows: [{ role: 'MEMBER', scan_id: 'scan-1', id: 'scan-1', name: 'Scan 42', slug: 'scan-42', logo_id: null, status: 'ACTIVE' }]
        });
      }
      return Promise.resolve({ rows: [] });
    });

    const data = await load(
      baseEvent({
        user: { id: 'user-1', email: 'reader@example.com' },
        sessionCache: null,
        authState: 'AUTHENTICATED',
        role: 'LEITOR'
      })
    );

    expect(data.user).toEqual({ id: 'user-1', email: 'reader@example.com' });
    expect(data.profile.display_name).toBe('Nox Reader');
    expect(data.profile.role).toBe('LEITOR');
    expect(data.unread).toBe(4);
    expect(data.userScans).toHaveLength(1);
    expect(data.userScans[0].name).toBe('Scan 42');
  });

  it('keeps an authenticated user visible when the fallback query times out', async () => {
    mocks.execute.mockImplementation((_sql: string, _params: unknown[], _env: unknown, signal?: AbortSignal) => {
      mocks.signals.push(signal);
      return hanging(signal);
    });

    const data = await load(
      baseEvent({
        user: { id: 'user-1', email: 'reader@example.com' },
        sessionCache: null,
        authState: 'AUTHENTICATED',
        role: 'LEITOR'
      })
    );

    expect(data.authState).toBe('AUTHENTICATED');
    expect(data.profile.id).toBe('user-1');
    expect(data.profile.display_name).toBe('reader');
    expect(data.profile.role).toBe('LEITOR');
    expect(mocks.signals.filter(Boolean).every((signal) => signal?.aborted)).toBe(true);
  });

  it('does not call setHeaders with cache-control when authenticated so child routes never collide', async () => {
    mocks.execute.mockResolvedValue({ rows: [] });
    const setHeaders = vi.fn();

    await load({
      ...baseEvent({
        user: { id: 'user-1', email: 'reader@example.com' },
        sessionCache: { profile: { id: 'user-1', username: 'nox', display_name: 'Nox', role: 'LEITOR' }, unread: 0, userScans: [] },
        authState: 'AUTHENTICATED',
        role: 'LEITOR'
      }),
      setHeaders
    });

    expect(setHeaders).not.toHaveBeenCalled();
  });
});
