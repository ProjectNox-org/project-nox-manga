import { createHash } from 'node:crypto';
import { isAutomatedTestRuntime, type EmailProviderId } from './email-guard';
import type {
  EmailCategory as EmailEventCategory,
  EmailDispatchPriority as EmailRoutePriority
} from './email-router';
import { executePostgresSql, withPostgresTransaction } from './postgres';

export interface ProviderQuotaPolicy {
  perSecondLimit?: number;
  hourlyLimit?: number;
  hourlyCriticalReserve?: number;
  dailyLimit: number;
  dailyCriticalReserve: number;
  monthlyLimit: number;
  monthlyCriticalReserve: number;
  storedContactsLimit?: number;
  storedContactsWarning?: number;
  storedContactsBlockNew?: number;
  resetTimezone: 'UTC';
}

/**
 * Free-tier limits verified directly on Brevo, Resend, SendPulse and Mailjet,
 * paired with dedicated capacity reserves so operational traffic never starves
 * critical authentication/security emails.
 */
export const PROVIDER_QUOTA_POLICIES: Record<EmailProviderId, ProviderQuotaPolicy> = {
  brevo: {
    dailyLimit: 300,
    dailyCriticalReserve: 60, // Non-critical capped at 240/day; 60/day reserved for AUTH/SECURITY
    monthlyLimit: 9000,
    monthlyCriticalReserve: 1500,
    resetTimezone: 'UTC'
  },
  resend: {
    perSecondLimit: 10,
    dailyLimit: 100,
    dailyCriticalReserve: 35, // Non-CRITICAL fallbacks capped at 65/day; 35/day reserved for CRITICAL security/auth
    monthlyLimit: 3000,
    monthlyCriticalReserve: 900, // Non-CRITICAL capped at 2100/month
    resetTimezone: 'UTC'
  },
  sendpulse: {
    hourlyLimit: 50,
    hourlyCriticalReserve: 10, // NORMAL capped at 40/h; 10/h reserved for HIGH/CRITICAL
    dailyLimit: 400,
    dailyCriticalReserve: 60, // NORMAL capped at 340/day
    monthlyLimit: 12000,
    monthlyCriticalReserve: 1000, // NORMAL capped at 11000/month
    resetTimezone: 'UTC'
  },
  mailjet: {
    dailyLimit: 200,
    dailyCriticalReserve: 40, // NORMAL capped at 160/day; 40/day reserved for HIGH
    monthlyLimit: 6000,
    monthlyCriticalReserve: 1000,
    storedContactsLimit: 1000,
    storedContactsWarning: 750,
    storedContactsBlockNew: 900,
    resetTimezone: 'UTC'
  }
};

export type QuotaWindowKind = 'HOUR' | 'DAY' | 'MONTH';

export interface QuotaReservationHandle {
  provider: EmailProviderId;
  windows: Array<{ kind: QuotaWindowKind; key: string }>;
  usedPersistentDb: boolean;
}

export interface QuotaReserveOutcome {
  allowed: boolean;
  reason?: string;
  retryAfterSeconds?: number;
  reservation?: QuotaReservationHandle;
  knownContactsCount?: number;
  contactWarning?: boolean;
}

export interface SuppressionCheckOutcome {
  suppressed: boolean;
  blocksMandatory: boolean;
  fallbackEligible: boolean;
  reason?: string;
}

const inMemoryCounters = new Map<string, number>();
const inMemoryContacts = new Map<EmailProviderId, Set<string>>();
const inMemorySuppressions = new Map<
  string,
  { reason: string; blocksMandatory: boolean; provider: EmailProviderId | 'global' }
>();
const perSecondTimestamps = new Map<EmailProviderId, number[]>();

export function resetInMemoryQuotaAndSuppressionState(): void {
  inMemoryCounters.clear();
  inMemoryContacts.clear();
  inMemorySuppressions.clear();
  perSecondTimestamps.clear();
}

export function hashEmailForLedger(email: string): string {
  const normalized = String(email || '').trim().toLowerCase();
  return createHash('sha256').update(normalized).digest('hex');
}

export function computeProviderWindowKeys(now: Date = new Date()): {
  hourKey: string;
  dayKey: string;
  monthKey: string;
  secToNextHour: number;
  secToNextDay: number;
  secToNextMonth: number;
} {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const h = String(now.getUTCHours()).padStart(2, '0');

  const nextHourMs = Date.UTC(y, now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + 1, 0, 5);
  const nextDayMs = Date.UTC(y, now.getUTCMonth(), now.getUTCDate() + 1, 0, 5, 0);
  const nextMonthMs = Date.UTC(y, now.getUTCMonth() + 1, 1, 0, 5, 0);
  const nowMs = now.getTime();

  return {
    hourKey: `${y}-${m}-${d}T${h}`,
    dayKey: `${y}-${m}-${d}`,
    monthKey: `${y}-${m}`,
    secToNextHour: Math.max(60, Math.ceil((nextHourMs - nowMs) / 1000)),
    secToNextDay: Math.max(300, Math.ceil((nextDayMs - nowMs) / 1000)),
    secToNextMonth: Math.max(900, Math.ceil((nextMonthMs - nowMs) / 1000))
  };
}

function isPriorityProtectedForReserve(
  provider: EmailProviderId,
  category: EmailEventCategory,
  priority: EmailRoutePriority
): boolean {
  if (category === 'AUTH' || category === 'SECURITY' || priority === 'CRITICAL') {
    return true;
  }
  if (provider === 'sendpulse' || provider === 'mailjet') {
    return priority === 'HIGH';
  }
  return false;
}

export function resolveEffectiveWindowCaps(
  provider: EmailProviderId,
  category: EmailEventCategory,
  priority: EmailRoutePriority
): {
  hourlyCap: number | null;
  dailyCap: number;
  monthlyCap: number;
} {
  const policy = PROVIDER_QUOTA_POLICIES[provider];
  const protectedTraffic = isPriorityProtectedForReserve(provider, category, priority);

  return {
    hourlyCap: policy.hourlyLimit
      ? protectedTraffic
        ? policy.hourlyLimit
        : Math.max(1, policy.hourlyLimit - (policy.hourlyCriticalReserve || 0))
      : null,
    dailyCap: protectedTraffic
      ? policy.dailyLimit
      : Math.max(1, policy.dailyLimit - policy.dailyCriticalReserve),
    monthlyCap: protectedTraffic
      ? policy.monthlyLimit
      : Math.max(1, policy.monthlyLimit - policy.monthlyCriticalReserve)
  };
}

function tryConsumePerSecondRate(provider: EmailProviderId, nowMs: number): { ok: boolean; retryAfterSeconds: number } {
  const limit = PROVIDER_QUOTA_POLICIES[provider].perSecondLimit;
  if (!limit) return { ok: true, retryAfterSeconds: 0 };

  const cutoff = nowMs - 1000;
  const active = (perSecondTimestamps.get(provider) || []).filter((ts) => ts > cutoff);
  if (active.length >= limit) {
    perSecondTimestamps.set(provider, active);
    return { ok: false, retryAfterSeconds: 2 };
  }
  active.push(nowMs);
  perSecondTimestamps.set(provider, active);
  return { ok: true, retryAfterSeconds: 0 };
}

function buildRequiredWindows(
  provider: EmailProviderId,
  category: EmailEventCategory,
  priority: EmailRoutePriority,
  now: Date
): Array<{ kind: QuotaWindowKind; key: string; cap: number; retrySec: number; reasonPrefix: string }> {
  const keys = computeProviderWindowKeys(now);
  const caps = resolveEffectiveWindowCaps(provider, category, priority);
  const list: Array<{ kind: QuotaWindowKind; key: string; cap: number; retrySec: number; reasonPrefix: string }> = [];

  if (caps.hourlyCap !== null) {
    list.push({
      kind: 'HOUR',
      key: keys.hourKey,
      cap: caps.hourlyCap,
      retrySec: keys.secToNextHour,
      reasonPrefix: 'hourly_cap'
    });
  }
  list.push({
    kind: 'DAY',
    key: keys.dayKey,
    cap: caps.dailyCap,
    retrySec: keys.secToNextDay,
    reasonPrefix: 'daily_cap'
  });
  list.push({
    kind: 'MONTH',
    key: keys.monthKey,
    cap: caps.monthlyCap,
    retrySec: keys.secToNextMonth,
    reasonPrefix: 'monthly_cap'
  });
  return list;
}

function reserveInMemory(
  provider: EmailProviderId,
  recipientHash: string,
  windows: Array<{ kind: QuotaWindowKind; key: string; cap: number; retrySec: number; reasonPrefix: string }>
): QuotaReserveOutcome {
  const policy = PROVIDER_QUOTA_POLICIES[provider];
  let knownCount = 0;
  let contactWarning = false;

  if (provider === 'mailjet' && policy.storedContactsBlockNew) {
    const known = inMemoryContacts.get(provider) || new Set<string>();
    const alreadyKnown = known.has(recipientHash);
    knownCount = known.size;
    if (!alreadyKnown && known.size >= policy.storedContactsBlockNew) {
      return {
        allowed: false,
        reason: 'mailjet_stored_contacts_cap',
        retryAfterSeconds: 1800,
        knownContactsCount: known.size,
        contactWarning: true
      };
    }
    if (known.size >= (policy.storedContactsWarning || 750)) {
      contactWarning = true;
    }
  }

  for (const w of windows) {
    const ck = `${provider}:${w.kind}:${w.key}`;
    const cur = inMemoryCounters.get(ck) || 0;
    if (cur >= w.cap) {
      return {
        allowed: false,
        reason: `${provider}_${w.reasonPrefix}`,
        retryAfterSeconds: w.retrySec,
        knownContactsCount: knownCount,
        contactWarning
      };
    }
  }

  for (const w of windows) {
    const ck = `${provider}:${w.kind}:${w.key}`;
    inMemoryCounters.set(ck, (inMemoryCounters.get(ck) || 0) + 1);
  }
  if (provider === 'mailjet') {
    let known = inMemoryContacts.get(provider);
    if (!known) {
      known = new Set<string>();
      inMemoryContacts.set(provider, known);
    }
    known.add(recipientHash);
    knownCount = known.size;
  }

  return {
    allowed: true,
    knownContactsCount: knownCount,
    contactWarning,
    reservation: {
      provider,
      windows: windows.map((w) => ({ kind: w.kind, key: w.key })),
      usedPersistentDb: false
    }
  };
}

export async function tryReserveProviderQuota({
  provider,
  category,
  priority,
  recipientEmail,
  now = new Date(),
  platformEnv
}: {
  provider: EmailProviderId;
  category: EmailEventCategory;
  priority: EmailRoutePriority;
  recipientEmail: string;
  now?: Date;
  platformEnv?: any;
}): Promise<QuotaReserveOutcome> {
  const secRate = tryConsumePerSecondRate(provider, now.getTime());
  if (!secRate.ok) {
    return {
      allowed: false,
      reason: `${provider}_per_second_cap`,
      retryAfterSeconds: secRate.retryAfterSeconds
    };
  }

  const recipientHash = hashEmailForLedger(recipientEmail);
  const windows = buildRequiredWindows(provider, category, priority, now);
  const policy = PROVIDER_QUOTA_POLICIES[provider];
  const usePersistentQuotaDb = !isAutomatedTestRuntime() || Boolean(platformEnv?.USE_PERSISTENT_QUOTA_DB);

  if (usePersistentQuotaDb) {
  try {
    let txWorked = false;
    const outcome = await withPostgresTransaction<QuotaReserveOutcome>(platformEnv, async (client) => {
      let knownCount = 0;
      let contactWarning = false;

      if (provider === 'mailjet' && policy.storedContactsBlockNew) {
        const existRes = await client.query(
          `SELECT 1 FROM public.email_provider_known_contacts WHERE provider = $1 AND recipient_hash = $2 LIMIT 1`,
          [provider, recipientHash]
        );
        if (!existRes || !Array.isArray(existRes.rows)) {
          throw new Error('QUOTA_DB_MOCK_UNCONFIGURED');
        }
        const alreadyKnown = existRes.rows.length > 0;
        const cntRes = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM public.email_provider_known_contacts WHERE provider = $1`,
          [provider]
        );
        knownCount = Number(cntRes?.rows?.[0]?.cnt ?? 0);
        if (!alreadyKnown && knownCount >= policy.storedContactsBlockNew) {
          txWorked = true;
          return {
            allowed: false,
            reason: 'mailjet_stored_contacts_cap',
            retryAfterSeconds: 1800,
            knownContactsCount: knownCount,
            contactWarning: true
          };
        }
        if (knownCount >= (policy.storedContactsWarning || 750)) {
          contactWarning = true;
          console.warn('[MAILJET_CONTACTS_PREVENTIVE_WARNING]', { knownCount, limit: policy.storedContactsLimit });
        }
      }

      for (const w of windows) {
        await client.query(
          `INSERT INTO public.email_provider_quota_counters (provider, window_kind, window_key, used_count)
           VALUES ($1, $2, $3, 0)
           ON CONFLICT (provider, window_kind, window_key) DO NOTHING`,
          [provider, w.kind, w.key]
        );
        const updRes = await client.query(
          `UPDATE public.email_provider_quota_counters
              SET used_count = used_count + 1,
                  updated_at = now()
            WHERE provider = $1 AND window_kind = $2 AND window_key = $3
              AND used_count < $4
            RETURNING used_count`,
          [provider, w.kind, w.key, w.cap]
        );
        if (!updRes || typeof updRes.rowCount !== 'number') {
          throw new Error('QUOTA_DB_MOCK_UNCONFIGURED');
        }
        if (updRes.rowCount === 0) {
          txWorked = true;
          // Throwing rolls back any window incremented earlier in this transaction cleanly.
          throw Object.assign(new Error('QUOTA_WINDOW_EXCEEDED'), {
            quotaDenied: {
              allowed: false,
              reason: `${provider}_${w.reasonPrefix}`,
              retryAfterSeconds: w.retrySec,
              knownContactsCount: knownCount,
              contactWarning
            }
          });
        }
      }

      if (provider === 'mailjet') {
        await client.query(
          `INSERT INTO public.email_provider_known_contacts (provider, recipient_hash)
           VALUES ($1, $2)
           ON CONFLICT (provider, recipient_hash) DO UPDATE SET last_seen_at = now()`,
          [provider, recipientHash]
        );
      }

      txWorked = true;
      return {
        allowed: true,
        knownContactsCount: knownCount,
        contactWarning,
        reservation: {
          provider,
          windows: windows.map((w) => ({ kind: w.kind, key: w.key })),
          usedPersistentDb: true
        }
      };
    });

    if (txWorked && outcome) {
      return outcome;
    }
  } catch (err: any) {
    if (err?.quotaDenied) {
      return err.quotaDenied as QuotaReserveOutcome;
    }
    const code = err?.code;
    // Fall back to in-memory enforcement when migration isn't applied (42P01) or mock DB returns nothing.
    if (
      code !== '42P01' &&
      code !== '42703' &&
      err?.message !== 'QUOTA_DB_MOCK_UNCONFIGURED' &&
      !String(err?.message || '').includes('does not exist')
    ) {
      // Transient DB error in non-test environments still falls back safely to in-memory caps rather than crashing dispatch.
    }
  }
  }

  return reserveInMemory(provider, recipientHash, windows);
}

export async function releaseProviderQuota(
  handle: QuotaReservationHandle | undefined,
  platformEnv?: any
): Promise<void> {
  if (!handle) return;
  if (!handle.usedPersistentDb) {
    for (const w of handle.windows) {
      const ck = `${handle.provider}:${w.kind}:${w.key}`;
      const cur = inMemoryCounters.get(ck) || 0;
      if (cur > 0) inMemoryCounters.set(ck, cur - 1);
    }
    return;
  }

  for (const w of handle.windows) {
    await executePostgresSql(
      `UPDATE public.email_provider_quota_counters
          SET used_count = GREATEST(0, used_count - 1),
              updated_at = now()
        WHERE provider = $1 AND window_kind = $2 AND window_key = $3`,
      [handle.provider, w.kind, w.key],
      platformEnv
    ).catch(() => {});
  }
}

export async function recordRecipientSuppression({
  recipientEmail,
  provider,
  reason,
  blocksMandatory,
  lastEvent,
  platformEnv
}: {
  recipientEmail: string;
  provider: EmailProviderId | 'global';
  reason: 'HARD_BOUNCE' | 'SPAM_COMPLAINT' | 'PROVIDER_UNSUBSCRIBED';
  blocksMandatory: boolean;
  lastEvent?: string;
  platformEnv?: any;
}): Promise<void> {
  const email = String(recipientEmail || '').trim();
  if (!email) return;
  const recipientHash = hashEmailForLedger(email);
  const storedProvider = blocksMandatory ? 'global' : provider;

  inMemorySuppressions.set(`${recipientHash}:${storedProvider}:${reason}`, {
    reason,
    blocksMandatory,
    provider: storedProvider
  });

  if (!isAutomatedTestRuntime() || Boolean(platformEnv?.USE_PERSISTENT_QUOTA_DB)) {
    await executePostgresSql(
      `INSERT INTO public.email_recipient_suppressions
         (recipient_hash, provider, reason, blocks_mandatory, last_event)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (recipient_hash, provider, reason) DO UPDATE SET
         blocks_mandatory = public.email_recipient_suppressions.blocks_mandatory OR EXCLUDED.blocks_mandatory,
         last_event = COALESCE(EXCLUDED.last_event, public.email_recipient_suppressions.last_event),
         updated_at = now()`,
      [recipientHash, storedProvider, reason, blocksMandatory, lastEvent || null],
      platformEnv
    ).catch(() => {});
  }
}

export async function checkRecipientSuppression({
  recipientEmail,
  provider,
  isMandatory,
  platformEnv
}: {
  recipientEmail: string;
  provider: EmailProviderId;
  isMandatory: boolean;
  platformEnv?: any;
}): Promise<SuppressionCheckOutcome> {
  const recipientHash = hashEmailForLedger(recipientEmail);

  const evaluateRows = (
    rows: Array<{ provider: string; reason: string; blocks_mandatory: boolean }>
  ): SuppressionCheckOutcome => {
    const globalHardBlock = rows.find(
      (r) => r.blocks_mandatory || r.reason === 'HARD_BOUNCE' || r.reason === 'SPAM_COMPLAINT'
    );
    if (globalHardBlock) {
      return {
        suppressed: true,
        blocksMandatory: true,
        fallbackEligible: false,
        reason: `suppressed:${globalHardBlock.reason.toLowerCase()}`
      };
    }

    const providerOptOut = rows.find(
      (r) => !r.blocks_mandatory && (r.provider === provider || r.provider === 'global')
    );
    if (providerOptOut) {
      return {
        suppressed: true,
        blocksMandatory: false,
        // Mandatory security/auth emails must not be dropped because of a provider-injected List-Unsubscribe header:
        // allow pre-acceptance fallback toward a provider that honors header-free mandatory mail (e.g., Resend).
        fallbackEligible: isMandatory,
        reason: `provider_unsubscribed:${provider}`
      };
    }

    return { suppressed: false, blocksMandatory: false, fallbackEligible: false };
  };

  const memMatches: Array<{ provider: string; reason: string; blocks_mandatory: boolean }> = [];
  for (const [k, v] of inMemorySuppressions.entries()) {
    if (k.startsWith(`${recipientHash}:`)) {
      memMatches.push({ provider: v.provider, reason: v.reason, blocks_mandatory: v.blocksMandatory });
    }
  }
  const memResult = evaluateRows(memMatches);
  if (memResult.suppressed) return memResult;

  if (!isAutomatedTestRuntime() || Boolean(platformEnv?.USE_PERSISTENT_QUOTA_DB)) {
    try {
      const res = await executePostgresSql<{ provider: string; reason: string; blocks_mandatory: boolean }>(
        `SELECT provider, reason, blocks_mandatory
           FROM public.email_recipient_suppressions
          WHERE recipient_hash = $1
            AND (provider = $2 OR provider = 'global' OR blocks_mandatory = true)`,
        [recipientHash, provider],
        platformEnv
      );
      if (res && Array.isArray(res.rows) && res.rows.length > 0) {
        return evaluateRows(res.rows);
      }
    } catch {
      // Table absent in un-migrated/test DB -> fail open cleanly
    }
  }

  return { suppressed: false, blocksMandatory: false, fallbackEligible: false };
}
