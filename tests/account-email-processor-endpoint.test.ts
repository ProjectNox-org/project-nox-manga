// The internal processor is the real entry point the Worker cron hits. This
// test pins the composition contract:
//   - each request runs exactly one scan round with the request platform env;
//   - the account outbox runs once per request as a separate, non-failing branch;
//   - ANY degraded queue (scan unavailable, reconciliation pending/failed,
//     account terminal failure, lost lease, or account error) yields a non-2xx
//     status and ok:false instead of a misleading 200;
//   - a scan failure leaves the process sanitized to a fixed allow-listed code.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  processPendingEmailOutbox: vi.fn(),
  reconcileUncertainEmailOutbox: vi.fn(),
  countFailedScanEmailOutbox: vi.fn(),
  dispatchStaleTaskReminders: vi.fn(),
  dispatchUnclaimedStageReminders: vi.fn(),
  dispatchDeadlineWarnings: vi.fn(),
  runAccountOutboxIsolated: vi.fn(),
  countOutstandingAccountEmailFailures: vi.fn(),
  countChapterEmailStates: vi.fn(),
  countChapterEmailRelayHealth: vi.fn()
}));

vi.mock('$lib/server/notifications', () => ({
  processPendingEmailOutbox: mocks.processPendingEmailOutbox,
  reconcileUncertainEmailOutbox: mocks.reconcileUncertainEmailOutbox,
  countFailedScanEmailOutbox: mocks.countFailedScanEmailOutbox,
  countChapterEmailStates: mocks.countChapterEmailStates,
  countChapterEmailRelayHealth: mocks.countChapterEmailRelayHealth
}));
vi.mock('$lib/server/pipeline-reminders', () => ({
  dispatchStaleTaskReminders: mocks.dispatchStaleTaskReminders,
  dispatchUnclaimedStageReminders: mocks.dispatchUnclaimedStageReminders,
  dispatchDeadlineWarnings: mocks.dispatchDeadlineWarnings
}));
vi.mock('$lib/server/account-email-outbox', () => ({
  runAccountOutboxIsolated: mocks.runAccountOutboxIsolated,
  countOutstandingAccountEmailFailures: mocks.countOutstandingAccountEmailFailures
}));

import { GET, POST } from '../src/routes/api/internal/email-processor/+server';

const locals = { user: { id: 'admin-1' }, role: 'ADMIN' } as any;

const event = (search = '?limit=7&id=abc', platform: any = { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }) => ({
  request: new Request('https://nox.example/api/internal/email-processor' + search),
  url: new URL('https://nox.example/api/internal/email-processor' + search),
  locals,
  platform
});

const healthyAccount = { claimed: 3, sent: 3, retried: 0, failed: 0, skipped: 0, purged: 1, lastError: null };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.processPendingEmailOutbox.mockResolvedValue({ processed: 2, sent: 2, failed: 0, details: ['scan'] });
  mocks.reconcileUncertainEmailOutbox.mockResolvedValue({ reconciled: 1, retried: 0, waiting: 0, error: false });
  mocks.dispatchStaleTaskReminders.mockResolvedValue({ scanned: 0, reminded: 0, unassignedDueToRemoval: 0, dedupedOrSkipped: 0, details: [] });
  mocks.dispatchUnclaimedStageReminders.mockResolvedValue({ scanned: 0, reminded: 0, dedupedOrSkipped: 0, details: [] });
  mocks.dispatchDeadlineWarnings.mockResolvedValue({ scanned: 0, warned: 0, dedupedOrSkipped: 0, details: [] });
  mocks.runAccountOutboxIsolated.mockResolvedValue({ ...healthyAccount });
  mocks.countOutstandingAccountEmailFailures.mockResolvedValue({ failed: 0, error: false });
  mocks.countFailedScanEmailOutbox.mockResolvedValue({ failed: 0, error: false });
  mocks.countChapterEmailStates.mockResolvedValue({ failed: 0, noAddress: 0, pending: 0, oldestPendingSeconds: 0, error: false });
  mocks.countChapterEmailRelayHealth.mockResolvedValue({ ok: true, lastSqlstate: null, since: null, error: false });
});

describe('email processor endpoint', () => {
  it('runs exactly one scan-queue round with the request platform env and returns 200 when healthy', async () => {
    const res = await GET(event() as any);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(mocks.processPendingEmailOutbox).toHaveBeenCalledTimes(1);
    expect(mocks.processPendingEmailOutbox).toHaveBeenCalledWith(7, 'abc', expect.objectContaining({ HYPERDRIVE: expect.any(Object) }));
    expect(mocks.reconcileUncertainEmailOutbox).toHaveBeenCalledTimes(1);
    expect(mocks.dispatchStaleTaskReminders).toHaveBeenCalledWith({ platform: expect.anything() });
    expect(body).toMatchObject({ ok: true, processed: 2, sent: 2, reconciliation: { reconciled: 1 } });
  });

  it('runs the account outbox once per request and reports its stats separately', async () => {
    const body = await (await GET(event() as any)).json();
    expect(mocks.runAccountOutboxIsolated).toHaveBeenCalledWith(
      expect.objectContaining({ env: expect.anything(), workerId: 'email-processor-endpoint', limit: 7 })
    );
    expect(body.accountOutbox).toEqual(healthyAccount);
  });

  it('POST runs the same composition', async () => {
    const res = await POST(event() as any);
    expect(res.status).toBe(200);
    expect((await res.json()).accountOutbox.claimed).toBe(3);
  });

  it('degrades on an allow-listed scan failure without leaking message/name', async () => {
    mocks.processPendingEmailOutbox.mockRejectedValue(Object.assign(new Error('recipient member@example.test leaked'), { code: '42883', name: 'LeakyName' }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await GET(event() as any);
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.scanOutbox).toEqual({ available: false, error: '42883' });
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain('member@example.test');
    expect(logged).not.toContain('LeakyName');
    expect(JSON.stringify(body)).not.toContain('member@example.test');
    errorSpy.mockRestore();
  });

  it('collapses an unknown scan error code to a fixed token', async () => {
    mocks.processPendingEmailOutbox.mockRejectedValue(Object.assign(new Error('boom'), { code: 'PII_IN_CODE', name: 'x' }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await GET(event() as any);
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.scanOutbox).toEqual({ available: false, error: 'scan_outbox_unavailable' });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('PII_IN_CODE');
    errorSpy.mockRestore();
  });

  it('degrades when reconciliation reports uncertain rows waiting', async () => {
    mocks.reconcileUncertainEmailOutbox.mockResolvedValue({ reconciled: 0, retried: 0, waiting: 2, error: false });
    const res = await GET(event() as any);
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.reconciliation.waiting).toBe(2);
  });

  it('degrades when reconciliation itself errors', async () => {
    mocks.reconcileUncertainEmailOutbox.mockResolvedValue({ reconciled: 0, retried: 0, waiting: 0, error: true });
    const res = await GET(event() as any);
    expect(res.status).toBe(503);
    expect((await res.json()).ok).toBe(false);
  });

  it('degrades on an account terminal failure', async () => {
    mocks.runAccountOutboxIsolated.mockResolvedValue({ ...healthyAccount, claimed: 1, sent: 0, failed: 1 });
    const res = await GET(event() as any);
    expect(res.status).toBe(503);
    expect((await res.json()).ok).toBe(false);
  });

  it('degrades on a lost account lease (skipped)', async () => {
    mocks.runAccountOutboxIsolated.mockResolvedValue({ ...healthyAccount, claimed: 1, sent: 0, skipped: 1 });
    const res = await GET(event() as any);
    expect(res.status).toBe(503);
    expect((await res.json()).ok).toBe(false);
  });

  it('degrades on an account outbox error while keeping the scan round result', async () => {
    mocks.runAccountOutboxIsolated.mockResolvedValue({ ...healthyAccount, claimed: 0, sent: 0, purged: 0, lastError: 'db_down' });
    const res = await GET(event() as any);
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.ok).toBe(false);
    expect(body.processed).toBe(2);
    expect(body.accountOutbox.lastError).toBe('db_down');
  });

  it('degrades on a pre-existing account FAILED row in every round (N and N+1)', async () => {
    mocks.countOutstandingAccountEmailFailures.mockResolvedValue({ failed: 1, error: false });

    const first = await GET(event() as any);
    expect(first.status).toBe(503);
    expect((await first.json()).outstandingFailures).toEqual({ account: 1, scan: 0, chapter: 0, chapterNoAddress: 0, error: false });

    const second = await GET(event() as any);
    expect(second.status).toBe(503);
    expect((await second.json()).outstandingFailures.account).toBe(1);
    expect(mocks.countOutstandingAccountEmailFailures).toHaveBeenCalledTimes(2);
  });

  it('degrades when the outstanding-failure read itself fails', async () => {
    mocks.countOutstandingAccountEmailFailures.mockResolvedValue({ failed: 0, error: true });
    const res = await GET(event() as any);
    expect(res.status).toBe(503);
    expect((await res.json()).outstandingFailures.error).toBe(true);
  });

  it('degrades on terminal scan failures without exposing any recipient data', async () => {
    mocks.countFailedScanEmailOutbox.mockResolvedValue({ failed: 2, error: false });
    const res = await GET(event() as any);
    const body = await res.json();
    expect(res.status).toBe(503);
    expect(body.outstandingFailures).toEqual({ account: 0, scan: 2, chapter: 0, chapterNoAddress: 0, error: false });
    expect(JSON.stringify(body)).not.toContain('@');
  });
});
