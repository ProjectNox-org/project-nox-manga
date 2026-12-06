import { env as privateEnv } from '$env/dynamic/private';
import {
  dispatchToIsolatedEmailSink,
  evaluateOutboundEmailGuard,
  getEnvValue,
  isAutomatedTestRuntime,
  isEmailSinkEnabled,
  isFetchMocked,
  parseRetryAfterSeconds,
  type EmailDeliveryStage,
  type ProviderSendResult
} from './email-guard';

export interface SendBrevoEmailParams {
  toEmail: string;
  toName?: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
  fromEmail?: string;
  fromName?: string;
  customHeaders?: Record<string, string>;
  tags?: string[];
  eventType?: string;
}

export type BrevoDeliveryStage = Extract<
  EmailDeliveryStage,
  'PROVIDER_ACCEPTED' | 'SINK_CAPTURED' | 'BLOCKED' | 'FAILED' | 'RETRYABLE'
>;

export interface SendBrevoEmailResult extends ProviderSendResult {
  deliveryStage?: EmailDeliveryStage;
}

export interface BrevoAccountQuotaSnapshot {
  ok: boolean;
  credits: number | null;
  planType: string | null;
  resetWindowUtc: string;
  checkedAt: string;
  status?: number;
  cached?: boolean;
}

let cachedQuota: { expiresAt: number; snapshot: BrevoAccountQuotaSnapshot } | null = null;
const QUOTA_CACHE_TTL_MS = 60_000;

export function clearBrevoQuotaCache(): void {
  cachedQuota = null;
}

export async function getBrevoAccountQuota({
  forceRefresh = false,
  platformEnv
}: {
  forceRefresh?: boolean;
  platformEnv?: any;
} = {}): Promise<BrevoAccountQuotaSnapshot> {
  const now = Date.now();
  if (!forceRefresh && cachedQuota && cachedQuota.expiresAt > now) {
    return { ...cachedQuota.snapshot, cached: true };
  }

  const baseSnapshot = (partial: Partial<BrevoAccountQuotaSnapshot>): BrevoAccountQuotaSnapshot => ({
    ok: false,
    credits: null,
    planType: null,
    resetWindowUtc: '00:00 UTC (21:00 BRT)',
    checkedAt: new Date().toISOString(),
    ...partial
  });

  if (isEmailSinkEnabled(platformEnv) || (isAutomatedTestRuntime() && !isFetchMocked())) {
    return baseSnapshot({ ok: true, credits: null, planType: 'sink', status: 200 });
  }

  const apiKey = getEnvValue(platformEnv, 'BREVO_API_KEY') || privateEnv.BREVO_API_KEY;
  if (!apiKey) {
    return baseSnapshot({ ok: false, status: 500 });
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch('https://api.brevo.com/v3/account', {
      headers: {
        accept: 'application/json',
        'api-key': apiKey
      },
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (!res.ok) {
      const snap = baseSnapshot({ ok: false, status: res.status });
      cachedQuota = { expiresAt: now + 15_000, snapshot: snap };
      return snap;
    }

    const data: any = await res.json().catch(() => ({}));
    const plans = Array.isArray(data?.plan) ? data.plan : [];
    const sendLimitPlan = plans.find((p: any) => p?.creditsType === 'sendLimit') || plans[0] || null;
    const credits = typeof sendLimitPlan?.credits === 'number' ? sendLimitPlan.credits : null;
    const planType = typeof sendLimitPlan?.type === 'string' ? sendLimitPlan.type : null;
    const snap = baseSnapshot({ ok: true, credits, planType, status: res.status });
    cachedQuota = { expiresAt: now + QUOTA_CACHE_TTL_MS, snapshot: snap };
    return snap;
  } catch {
    return baseSnapshot({ ok: false, status: 500 });
  }
}

export async function sendBrevoEmail(
  {
    toEmail,
    toName,
    subject,
    htmlContent,
    textContent,
    fromEmail,
    fromName,
    customHeaders,
    tags,
    eventType
  }: SendBrevoEmailParams,
  platformEnv?: any
): Promise<SendBrevoEmailResult> {
  const apiKey = getEnvValue(platformEnv, 'BREVO_API_KEY') || privateEnv.BREVO_API_KEY;
  const senderEmail =
    fromEmail ||
    getEnvValue(platformEnv, 'BREVO_FROM_EMAIL') ||
    privateEnv.BREVO_FROM_EMAIL ||
    'noreply@projectnox.org';
  const senderName =
    fromName ||
    getEnvValue(platformEnv, 'BREVO_FROM_NAME') ||
    privateEnv.BREVO_FROM_NAME ||
    'Project Nox';

  // 1. Isolated mail sink mode (never hits api.brevo.com or spends credits)
  if (isEmailSinkEnabled(platformEnv)) {
    return dispatchToIsolatedEmailSink({
      provider: 'brevo',
      eventType,
      toEmail,
      toName,
      subject,
      htmlContent,
      textContent,
      fromEmail: senderEmail,
      fromName: senderName,
      tags,
      customHeaders,
      platformEnv
    });
  }

  // 2. Hard block unmocked test runtime & synthetic QA payloads before network
  const guardBlock = evaluateOutboundEmailGuard({
    provider: 'brevo',
    toEmail,
    subject,
    tags,
    customHeaders
  });
  if (guardBlock) return guardBlock;

  if (!apiKey) {
    console.error('[BREVO] BREVO_API_KEY não configurada no ambiente.');
    return {
      success: false,
      status: 500,
      provider: 'brevo',
      error: 'Chave API da Brevo ausente',
      isPermanentFailure: false,
      deliveryStage: 'RETRYABLE',
      sentToNetwork: false,
      failureKind: 'PRE_ACCEPTANCE_CONFIG'
    };
  }

  const payload: any = {
    sender: { name: senderName, email: senderEmail },
    to: [{ email: toEmail, name: toName || toEmail }],
    subject,
    htmlContent
  };

  if (textContent && textContent.trim().length > 0) {
    payload.textContent = textContent;
  }
  if (customHeaders && Object.keys(customHeaders).length > 0) {
    payload.headers = customHeaders;
  }
  if (tags && tags.length > 0) {
    payload.tags = tags;
  }

  const startedAt = Date.now();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': apiKey,
        'content-type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    clearTimeout(timeout);
    const latencyMs = Date.now() - startedAt;

    const data: any = await res.json().catch(() => ({}));

    if (res.status === 201 || res.status === 200) {
      const msgId =
        data?.messageId || (Array.isArray(data?.messageIds) ? data.messageIds[0] : undefined);
      return {
        success: true,
        status: res.status,
        provider: 'brevo',
        messageId: msgId ? String(msgId) : undefined,
        // HTTP 201 proves provider acceptance only, never final inbox delivery.
        deliveryStage: 'PROVIDER_ACCEPTED',
        latencyMs,
        sentToNetwork: true
      };
    } else if (res.status === 402) {
      console.warn('[BREVO_402_QUOTA_EXHAUSTED]');
      cachedQuota = null;
      const nowDate = new Date();
      const nextUtcMidnight = Date.UTC(
        nowDate.getUTCFullYear(),
        nowDate.getUTCMonth(),
        nowDate.getUTCDate() + 1,
        0,
        5,
        0
      );
      const retryUntilReset = Math.max(900, Math.min(86400, Math.ceil((nextUtcMidnight - Date.now()) / 1000)));
      return {
        success: false,
        status: 402,
        provider: 'brevo',
        error: 'Cota diária Brevo esgotada (HTTP 402)',
        isRateLimit: true,
        isQuotaExhausted: true,
        retryAfterSeconds: retryUntilReset,
        isPermanentFailure: false,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_QUOTA'
      };
    } else if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(res, 60);
      // Provider messages can echo the recipient address: never log or return them.
      console.warn('[BREVO_429]', { retryAfterSeconds });
      return {
        success: false,
        status: 429,
        provider: 'brevo',
        error: 'Rate limit temporário excedido na API da Brevo (HTTP 429)',
        isRateLimit: true,
        retryAfterSeconds,
        isPermanentFailure: false,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_RATE_LIMIT'
      };
    } else if (res.status === 401) {
      console.error('[BREVO_AUTH_ERROR]', { status: res.status });
      return {
        success: false,
        status: 401,
        provider: 'brevo',
        error: 'Credencial da Brevo rejeitada (HTTP 401)',
        isPermanentFailure: false,
        retryAfterSeconds: 300,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_AUTH'
      };
    } else {
      // Brevo echoes the rejected address in `message`: log the status only.
      const rawMsg = String(data?.message || data?.code || '').toLowerCase();
      const isDomainUnverified =
        (res.status === 400 || res.status === 403 || res.status === 422) &&
        /(domain|sender|verified|dkim|spf|unauthorized sender)/.test(rawMsg);
      console.error('[BREVO_ERROR]', { status: res.status, isDomainUnverified });
      const isPermanent = !isDomainUnverified && (res.status === 400 || res.status === 404 || res.status === 422);
      const failureKind = isDomainUnverified
        ? 'PRE_ACCEPTANCE_DOMAIN'
        : res.status >= 500
          ? 'AMBIGUOUS_NETWORK_OR_5XX'
          : isPermanent
            ? 'PERMANENT_4XX'
            : 'PRE_ACCEPTANCE_DOMAIN';
      return {
        success: false,
        status: res.status,
        provider: 'brevo',
        error: `Falha no envio pela Brevo (HTTP ${res.status})`,
        isDomainUnverified,
        retryAfterSeconds: isDomainUnverified ? 900 : undefined,
        isPermanentFailure: isPermanent,
        deliveryStage: isPermanent ? 'FAILED' : 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind
      };
    }
  } catch (err: any) {
    const latencyMs = Date.now() - startedAt;
    // Exception text may carry the request URL (recipient/address): log the class only.
    const aborted = err?.name === 'AbortError';
    console.error('[BREVO_EXCEPTION]', aborted ? 'AbortError' : 'request_failed');
    return {
      success: false,
      status: 500,
      provider: 'brevo',
      error: aborted ? 'Timeout na conexão com a Brevo' : 'Falha de rede ao contatar a Brevo',
      isPermanentFailure: false,
      deliveryStage: 'RETRYABLE',
      latencyMs,
      sentToNetwork: true,
      failureKind: 'AMBIGUOUS_NETWORK_OR_5XX'
    };
  }
}

export interface BrevoEventRecord {
  email: string;
  date: string;
  messageId: string;
  event: string;
  subject: string;
  from?: string;
  ip?: string;
}

export async function queryBrevoEventsChecked({
  email,
  startDate,
  endDate,
  limit = 20,
  platformEnv
}: {
  email?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
  platformEnv?: any;
}): Promise<{ ok: true; events: BrevoEventRecord[] } | { ok: false; status: number }> {
  const apiKey = getEnvValue(platformEnv, 'BREVO_API_KEY') || privateEnv.BREVO_API_KEY;
  if (!apiKey) return { ok: false, status: 500 };

  const params = new URLSearchParams();
  if (email) params.set('email', email);
  if (startDate && endDate) {
    params.set('startDate', startDate.slice(0, 10));
    params.set('endDate', endDate.slice(0, 10));
  }
  params.set('limit', String(limit));
  params.set('sort', 'desc');

  try {
    const res = await fetch(`https://api.brevo.com/v3/smtp/statistics/events?${params.toString()}`, {
      headers: {
        accept: 'application/json',
        'api-key': apiKey
      }
    });
    if (!res.ok) {
      console.warn('[BREVO_EVENTS_QUERY_FAILED]', res.status);
      return { ok: false, status: res.status };
    }
    const data: any = await res.json().catch(() => ({}));
    return { ok: true, events: Array.isArray(data?.events) ? data.events : [] };
  } catch (err: any) {
    // The request URL embeds the address being queried: log the class only.
    console.error('[BREVO_EVENTS_QUERY_ERROR]', err?.name || 'request_failed');
    return { ok: false, status: 500 };
  }
}

export async function queryBrevoEvents({
  email,
  startDate,
  endDate,
  limit = 20,
  platformEnv
}: {
  email?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
  platformEnv?: any;
}): Promise<BrevoEventRecord[]> {
  const res = await queryBrevoEventsChecked({ email, startDate, endDate, limit, platformEnv });
  return res.ok ? res.events : [];
}
