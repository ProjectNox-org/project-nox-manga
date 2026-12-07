import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { getAllEmailProvidersHealth } from '$lib/server/email-service';
import { processPendingEmailOutbox, reconcileUncertainEmailOutbox, countFailedScanEmailOutbox, countChapterEmailStates, countChapterEmailRelayHealth } from '$lib/server/notifications';
import { dispatchStaleTaskReminders, dispatchUnclaimedStageReminders, dispatchDeadlineWarnings } from '$lib/server/pipeline-reminders';
import { runAccountOutboxIsolated, countOutstandingAccountEmailFailures } from '$lib/server/account-email-outbox';

function safeTokenCompare(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(provided);
  const b = encoder.encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function verifyAuthorization(request: Request, locals: App.Locals, platformEnv?: any): void {
  // Allow authenticated staff / admin users
  if (locals.user && ['ADMIN', 'STAFF_SITE', 'EDITOR'].includes(locals.role || '')) {
    return;
  }

  // Allow internal requests authenticated by Bearer NOX_STORAGE_BRIDGE_TOKEN
  const expectedToken = platformEnv?.NOX_STORAGE_BRIDGE_TOKEN || env.NOX_STORAGE_BRIDGE_TOKEN;
  const authHeader = request.headers.get('authorization') || '';
  if (expectedToken && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (safeTokenCompare(token, expectedToken)) {
      return;
    }
  }

  // Reject unauthorized third-party requests
  error(401, 'Unauthorized');
}

// Only known SQLSTATEs may leave the process. Anything else (an unexpected or
// attacker-influenced error object) collapses to a fixed token, so a raw
// `code`/`name`/`message` can never carry data to the log or the response.
const SAFE_SCAN_ERROR_CODES = new Set([
  '42883', // undefined_function
  '42P01', // undefined_table
  '3F000', // invalid_schema_name
  '28P01', // invalid_password
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '57P01', // admin_shutdown
  '53300', // too_many_connections
  '40001', // serialization_failure
]);

function sanitizeScanError(err: any): string {
  const code = typeof err?.code === 'string' ? err.code : '';
  return SAFE_SCAN_ERROR_CODES.has(code) ? code : 'scan_outbox_unavailable';
}

/**
 * The scan queue lives in the YSQL plane and is not provisioned by every
 * PostgreSQL deployment (e.g. the isolated PG used in QA). A scan-queue failure
 * is reported as a degraded status instead of throwing through the composed
 * endpoint; only a fixed, allow-listed code is logged or returned.
 */
async function runScanOutbox(
  limit: number,
  id: string | undefined,
  platformEnv: any
): Promise<{
  available: boolean;
  error: string | null;
  result: { processed: number; sent: number; failed: number; details: any[] };
}> {
  try {
    return { available: true, error: null, result: await processPendingEmailOutbox(limit, id, platformEnv) };
  } catch (err: any) {
    const code = sanitizeScanError(err);
    console.error('[EMAIL_PROCESSOR_SCAN_OUTBOX_ERROR]', { code });
    return {
      available: false,
      error: code,
      result: { processed: 0, sent: 0, failed: 0, details: [] }
    };
  }
}

async function composeEmailProcessor(url: URL, platform: App.Platform | undefined) {
  // Number('abc') / Number('NaN') / Number('Infinity') must not reach an
  // integer SQL parameter (PostgreSQL rejects NaN with 22P02).
  const requestedLimit = Number(url.searchParams.get('limit') || 25);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(50, Math.max(1, Math.trunc(requestedLimit)))
    : 25;
  const id = url.searchParams.get('id') || undefined;

  const [scan, reconResult, staleReminders, unclaimedReminders, deadlineWarnings, accountOutbox] = await Promise.all([
    runScanOutbox(limit, id, platform?.env),
    reconcileUncertainEmailOutbox(10, platform?.env).catch(() => ({ reconciled: 0, retried: 0, waiting: 0, error: true })),
    dispatchStaleTaskReminders({ platform }).catch(() => ({ scanned: 0, reminded: 0, unassignedDueToRemoval: 0, dedupedOrSkipped: 0, details: [] })),
    dispatchUnclaimedStageReminders({ platform }).catch(() => ({ scanned: 0, reminded: 0 })),
    dispatchDeadlineWarnings({ platform }).catch(() => ({ scanned: 0, reminded: 0 })),
    // Never rejects (see runAccountOutboxIsolated), so scan behaviour is unchanged.
    runAccountOutboxIsolated({ env: platform?.env, workerId: 'email-processor-endpoint', limit })
  ]);

  // The counts run AFTER the drains. Running them in the same Promise.all would
  // race the drain: a FAILED row written by THIS round (scan or account) could
  // be counted before the UPDATE committed, returning a healthy 200. Sequential
  // read here sees every terminal row, including the one just produced.
  const [accountFailures, scanFailures, chapterStates] = await Promise.all([
    // A terminal FAILED row from an earlier round must keep the endpoint
    // degraded on every later run, not only on the round that produced it.
    countOutstandingAccountEmailFailures(platform?.env),
    countFailedScanEmailOutbox(platform?.env),
    // Counts only; no address ever leaves these queries. RLS-safe: the count
    // function is SECURITY DEFINER because notifications is per-user RLS.
    countChapterEmailStates(platform?.env)
  ]);
  const [chapterEmailRelay, providersHealth] = await Promise.all([
    countChapterEmailRelayHealth(platform?.env),
    getAllEmailProvidersHealth(platform?.env).catch(() => ({
      brevo: {
        ok: false,
        credits: null,
        planType: null,
        resetWindowUtc: '00:00 UTC (21:00 BRT)',
        checkedAt: new Date().toISOString()
      },
      sendpulse: {
        ok: false,
        configured: false,
        domainVerified: false,
        sendersCount: null,
        checkedAt: new Date().toISOString()
      },
      mailjet: {
        ok: false,
        configured: false,
        domainVerified: false,
        storedContactsCount: null,
        storedContactsLimit: 1000,
        contactQuotaStatus: 'unknown' as const,
        checkedAt: new Date().toISOString()
      },
      resend: {
        ok: false,
        configured: false,
        domainVerified: false,
        region: null,
        dailyQuotaUsed: null,
        monthlyQuotaUsed: null,
        rateLimitRemaining: null,
        checkedAt: new Date().toISOString()
      }
    }))
  ]);
  const brevoQuota = providersHealth.brevo;

  // Counts only; no address ever leaves these queries.
  const outstandingFailures = {
    account: accountFailures.failed,
    scan: scanFailures.failed,
    chapter: chapterStates.failed,
    chapterNoAddress: chapterStates.noAddress,
    error: accountFailures.error || scanFailures.error || chapterStates.error
  };

  // Degrade whenever a queue needs attention: scan unavailable, account
  // terminal failure / lost lease / error, uncertain scan rows (or a failed
  // reconciliation) needing manual provider-verified reconciliation, or any
  // pre-existing terminal FAILED row / failed failure-count read.
  const accountDegraded = Boolean(accountOutbox.lastError) || accountOutbox.failed > 0 || accountOutbox.skipped > 0;
  const reconciliationDegraded = Boolean(reconResult.error) || reconResult.waiting > 0;
  const failuresDegraded = outstandingFailures.error || outstandingFailures.account > 0 || outstandingFailures.scan > 0
    || chapterStates.failed > 0 || chapterStates.oldestPendingSeconds > 7200;
  // A relay that last failed (permanent/terminal) must not report healthy; a
  // transient blip that is still retrying does not write health at all.
  const relayDegraded = chapterEmailRelay.error || !chapterEmailRelay.ok;
  const degraded = !scan.available || accountDegraded || reconciliationDegraded || failuresDegraded || relayDegraded;

  return json(
    {
      ok: !degraded,
      timestamp: new Date().toISOString(),
      ...scan.result,
      scanOutbox: { available: scan.available, error: scan.error },
      reconciliation: reconResult,
      staleReminders,
      unclaimedReminders,
      deadlineWarnings,
      accountOutbox,
      chapterEmailRelay: {
        ok: chapterEmailRelay.ok,
        lastSqlstate: chapterEmailRelay.lastSqlstate,
        since: chapterEmailRelay.since
      },
      brevoQuota,
      providers: providersHealth,
      outstandingFailures
    },
    // A degraded queue must not look like a healthy 200: the cron and the
    // external verifiers act on the HTTP status, not only the body.
    { status: degraded ? 503 : 200 }
  );
}

export const GET: RequestHandler = async ({ request, url, locals, platform }) => {
  verifyAuthorization(request, locals, platform?.env);
  return composeEmailProcessor(url, platform);
};

export const POST: RequestHandler = async ({ request, url, locals, platform }) => {
  verifyAuthorization(request, locals, platform?.env);
  return composeEmailProcessor(url, platform);
};
