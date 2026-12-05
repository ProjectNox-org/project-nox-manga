import { env as privateEnv } from '$env/dynamic/private';
import {
  getBrevoSinkUrl,
  isAutomatedTestRuntime,
  isBrevoSinkEnabled,
  isExampleReservedDomain,
  isFetchMocked,
  isTestOrSyntheticPayload,
  recordCapturedSinkEmail
} from './brevo-guard';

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
}

export type BrevoDeliveryStage = 'PROVIDER_ACCEPTED' | 'SINK_CAPTURED' | 'BLOCKED' | 'FAILED' | 'RETRYABLE';

export interface SendBrevoEmailResult {
  success: boolean;
  status: number;
  messageId?: string;
  error?: string;
  isRateLimit?: boolean;
  isQuotaExhausted?: boolean;
  retryAfterSeconds?: number;
  isPermanentFailure?: boolean;
  blockedReason?: string;
  deliveryStage?: BrevoDeliveryStage;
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

  if (isBrevoSinkEnabled(platformEnv) || (isAutomatedTestRuntime() && !isFetchMocked())) {
    return baseSnapshot({ ok: true, credits: null, planType: 'sink', status: 200 });
  }

  const apiKey = platformEnv?.BREVO_API_KEY || privateEnv.BREVO_API_KEY || process.env.BREVO_API_KEY;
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

export async function sendBrevoEmail({
  toEmail,
  toName,
  subject,
  htmlContent,
  textContent,
  fromEmail,
  fromName,
  customHeaders,
  tags
}: SendBrevoEmailParams): Promise<SendBrevoEmailResult> {
  const apiKey = privateEnv.BREVO_API_KEY || process.env.BREVO_API_KEY;
  const senderEmail = fromEmail || privateEnv.BREVO_FROM_EMAIL || process.env.BREVO_FROM_EMAIL || 'noreply@projectnox.org';
  const senderName = fromName || privateEnv.BREVO_FROM_NAME || process.env.BREVO_FROM_NAME || 'Project Nox';

  // 1. Isolated mail sink mode (never hits api.brevo.com or spends credits)
  if (isBrevoSinkEnabled()) {
    const sinkUrl = getBrevoSinkUrl();
    if (sinkUrl) {
      try {
        const res = await fetch(sinkUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-nox-mail-sink': '1' },
          body: JSON.stringify({
            sender: { name: senderName, email: senderEmail },
            to: [{ email: toEmail, name: toName || toEmail }],
            subject,
            htmlContent,
            ...(textContent?.trim() ? { textContent } : {}),
            ...(customHeaders ? { headers: customHeaders } : {}),
            ...(tags?.length ? { tags } : {})
          })
        });
        const data: any = await res.json().catch(() => ({}));
        return {
          success: res.ok,
          status: res.status,
          messageId: data?.messageId || `local-http-sink-${Date.now()}`,
          deliveryStage: 'SINK_CAPTURED'
        };
      } catch {
        return {
          success: false,
          status: 500,
          error: 'Falha ao enviar para o mail sink local',
          deliveryStage: 'FAILED'
        };
      }
    }

    const captured = recordCapturedSinkEmail({
      toEmail,
      toName,
      subject,
      htmlContent,
      textContent,
      fromEmail: senderEmail,
      fromName: senderName,
      tags,
      customHeaders
    });
    return {
      success: true,
      status: 201,
      messageId: captured.messageId,
      deliveryStage: 'SINK_CAPTURED'
    };
  }

  const fetchMocked = isFetchMocked();

  // 2. Hard block unmocked real Brevo calls from test/CI runners
  if (isAutomatedTestRuntime() && !fetchMocked) {
    console.warn('[BREVO_BLOCKED_TEST_RUNTIME]');
    return {
      success: false,
      status: 403,
      error: 'Envio real para Brevo bloqueado em ambiente de teste',
      isPermanentFailure: true,
      blockedReason: 'test_runtime_brevo_blocked',
      deliveryStage: 'BLOCKED'
    };
  }

  // 3. Block synthetic / unroutable RFC 2606 / QA addresses & payloads before network
  if (
    isTestOrSyntheticPayload({ toEmail, subject, tags, customHeaders }) ||
    (!fetchMocked && isExampleReservedDomain(toEmail))
  ) {
    console.warn('[BREVO_BLOCKED_SYNTHETIC]');
    return {
      success: false,
      status: 400,
      error: 'Destinatário ou payload sintético/de teste bloqueado antes da API Brevo',
      isPermanentFailure: true,
      blockedReason: 'synthetic_or_test_recipient_blocked',
      deliveryStage: 'BLOCKED'
    };
  }

  if (!apiKey) {
    console.error('[BREVO] BREVO_API_KEY não configurada no ambiente.');
    return { success: false, status: 500, error: 'Chave API da Brevo ausente', isPermanentFailure: false, deliveryStage: 'FAILED' };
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

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);

    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': apiKey,
        'content-type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    clearTimeout(timeout);

    const data: any = await res.json().catch(() => ({}));

    if (res.status === 201 || res.status === 200) {
      return {
        success: true,
        status: res.status,
        messageId: data?.messageId || undefined,
        // HTTP 201 proves provider acceptance only, never final inbox delivery.
        deliveryStage: 'PROVIDER_ACCEPTED'
      };
    } else if (res.status === 402) {
      console.warn('[BREVO_402_QUOTA_EXHAUSTED]');
      cachedQuota = null;
      return {
        success: false,
        status: 402,
        error: 'Cota diária Brevo esgotada (HTTP 402)',
        isRateLimit: true,
        isQuotaExhausted: true,
        retryAfterSeconds: 900,
        isPermanentFailure: false,
        deliveryStage: 'RETRYABLE'
      };
    } else if (res.status === 429) {
      const retryAfterHeader = res.headers.get('retry-after');
      const retryAfterSeconds = retryAfterHeader ? parseInt(retryAfterHeader, 10) : 60;
      // Provider messages can echo the recipient address: never log or return them.
      console.warn('[BREVO_429]', { retryAfterSeconds: isNaN(retryAfterSeconds) ? 60 : retryAfterSeconds });
      return {
        success: false,
        status: 429,
        error: 'Rate limit temporário excedido na API da Brevo (HTTP 429)',
        isRateLimit: true,
        retryAfterSeconds: isNaN(retryAfterSeconds) ? 60 : retryAfterSeconds,
        isPermanentFailure: false,
        deliveryStage: 'RETRYABLE'
      };
    } else {
      // Brevo echoes the rejected address in `message`: log the status only.
      console.error('[BREVO_ERROR]', { status: res.status });
      // Status 400 (ex: email com formato inválido, blocked, unverified domain) são permanentes
      const isPermanent = res.status === 400 || res.status === 401;
      return {
        success: false,
        status: res.status,
        error: `Falha no envio pela Brevo (HTTP ${res.status})`,
        isPermanentFailure: isPermanent,
        deliveryStage: isPermanent ? 'FAILED' : 'RETRYABLE'
      };
    }
  } catch (err: any) {
    // Exception text may carry the request URL (recipient/address): log the class only.
    const aborted = err?.name === 'AbortError';
    console.error('[BREVO_EXCEPTION]', aborted ? 'AbortError' : 'request_failed');
    return {
      success: false,
      status: 500,
      error: aborted ? 'Timeout na conexão com a Brevo' : 'Falha de rede ao contatar a Brevo'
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

export async function queryBrevoEvents({
  email,
  startDate,
  endDate,
  limit = 20
}: {
  email?: string;
  startDate?: string;
  endDate?: string;
  limit?: number;
}): Promise<BrevoEventRecord[]> {
  const apiKey = privateEnv.BREVO_API_KEY || process.env.BREVO_API_KEY;
  if (!apiKey) return [];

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
        'accept': 'application/json',
        'api-key': apiKey
      }
    });
    if (!res.ok) {
      console.warn('[BREVO_EVENTS_QUERY_FAILED]', res.status);
      return [];
    }
    const data: any = await res.json().catch(() => ({}));
    return Array.isArray(data?.events) ? data.events : [];
  } catch (err: any) {
    // The request URL embeds the address being queried: log the class only.
    console.error('[BREVO_EVENTS_QUERY_ERROR]', err?.name || 'request_failed');
    return [];
  }
}

