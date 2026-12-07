import { env as privateEnv } from '$env/dynamic/private';
import {
  dispatchToIsolatedEmailSink,
  evaluateOutboundEmailGuard,
  getEnvValue,
  isAutomatedTestRuntime,
  isEmailSinkEnabled,
  isFetchMocked,
  parseRetryAfterSeconds,
  type ProviderSendResult
} from '../email-guard';

export interface SendResendEmailParams {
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
  idempotencyKey?: string;
}

export interface ResendAccountHealthSnapshot {
  ok: boolean;
  configured: boolean;
  domainVerified: boolean;
  region: string | null;
  dailyQuotaUsed: number | null;
  monthlyQuotaUsed: number | null;
  rateLimitRemaining: number | null;
  checkedAt: string;
  status?: number;
  cached?: boolean;
}

let cachedHealth: { expiresAt: number; snapshot: ResendAccountHealthSnapshot } | null = null;
const HEALTH_CACHE_TTL_MS = 60_000;

export function clearResendHealthCache(): void {
  cachedHealth = null;
}

function parseOptionalInt(val: string | null): number | null {
  if (!val) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function formatResendFrom(name: string, email: string): string {
  const cleanName = String(name || 'Project Nox').replace(/[<>"]/g, '').trim() || 'Project Nox';
  const cleanEmail = String(email || 'noreply@projectnox.org').trim();
  return `${cleanName} <${cleanEmail}>`;
}

function derivePlainTextFallback(html: string): string {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function getResendAccountHealth({
  forceRefresh = false,
  platformEnv
}: {
  forceRefresh?: boolean;
  platformEnv?: any;
} = {}): Promise<ResendAccountHealthSnapshot> {
  const now = Date.now();
  if (!forceRefresh && cachedHealth && cachedHealth.expiresAt > now) {
    return { ...cachedHealth.snapshot, cached: true };
  }

  const base = (partial: Partial<ResendAccountHealthSnapshot>): ResendAccountHealthSnapshot => ({
    ok: false,
    configured: false,
    domainVerified: false,
    region: null,
    dailyQuotaUsed: null,
    monthlyQuotaUsed: null,
    rateLimitRemaining: null,
    checkedAt: new Date().toISOString(),
    ...partial
  });

  if (isEmailSinkEnabled(platformEnv) || (isAutomatedTestRuntime() && !isFetchMocked())) {
    return base({ ok: true, configured: true, domainVerified: true, region: 'sa-east-1', status: 200 });
  }

  const apiKey = getEnvValue(platformEnv, 'RESEND_API_KEY') || privateEnv.RESEND_API_KEY;
  if (!apiKey) {
    return base({ ok: false, configured: false, status: 500 });
  }

  const targetFrom = (
    getEnvValue(platformEnv, 'RESEND_FROM_EMAIL') ||
    privateEnv.RESEND_FROM_EMAIL ||
    'noreply@projectnox.org'
  ).toLowerCase();
  const targetDomain = targetFrom.split('@').pop() || 'projectnox.org';

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch('https://api.resend.com/domains', {
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: controller.signal
    });
    clearTimeout(timeout);

    const rateLimitRemaining = parseOptionalInt(res.headers.get('ratelimit-remaining'));
    if (!res.ok) {
      const snap = base({ ok: false, configured: true, rateLimitRemaining, status: res.status });
      cachedHealth = { expiresAt: now + 15_000, snapshot: snap };
      return snap;
    }

    const data: any = await res.json().catch(() => ({}));
    const list = Array.isArray(data?.data) ? data.data : [];
    const domainObj = list.find((d: any) => String(d?.name || '').toLowerCase() === targetDomain);
    const domainVerified = Boolean(
      domainObj &&
        String(domainObj.status || '').toLowerCase() === 'verified' &&
        String(domainObj?.capabilities?.sending || 'enabled').toLowerCase() === 'enabled'
    );

    const snap = base({
      ok: true,
      configured: true,
      domainVerified,
      region: domainObj?.region ? String(domainObj.region) : null,
      rateLimitRemaining,
      status: res.status
    });
    cachedHealth = { expiresAt: now + HEALTH_CACHE_TTL_MS, snapshot: snap };
    return snap;
  } catch {
    return base({ ok: false, configured: true, status: 500 });
  }
}

export async function queryResendEmailStatus({
  messageId,
  platformEnv
}: {
  messageId?: string | null;
  platformEnv?: any;
}): Promise<{ ok: boolean; lastEvent?: string; delivered?: boolean }> {
  const id = String(messageId || '').trim();
  if (!id) return { ok: false };
  const apiKey = getEnvValue(platformEnv, 'RESEND_API_KEY') || privateEnv.RESEND_API_KEY;
  if (!apiKey) return { ok: false };

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`https://api.resend.com/emails/${encodeURIComponent(id)}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (!res.ok) return { ok: false };
    const data: any = await res.json().catch(() => ({}));
    const lastEvent = String(data?.last_event || '').trim().toLowerCase();
    return {
      ok: true,
      lastEvent: lastEvent || undefined,
      delivered: lastEvent === 'delivered'
    };
  } catch {
    return { ok: false };
  }
}

export async function sendResendEmail(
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
    eventType,
    idempotencyKey
  }: SendResendEmailParams,
  platformEnv?: any
): Promise<ProviderSendResult> {
  const blocked = evaluateOutboundEmailGuard({
    provider: 'resend',
    toEmail,
    subject,
    tags,
    customHeaders
  });
  if (blocked) return blocked;

  const senderEmail = fromEmail || getEnvValue(platformEnv, 'RESEND_FROM_EMAIL') || privateEnv.RESEND_FROM_EMAIL || 'noreply@projectnox.org';
  const senderName = fromName || getEnvValue(platformEnv, 'RESEND_FROM_NAME') || privateEnv.RESEND_FROM_NAME || 'Project Nox';

  if (isEmailSinkEnabled(platformEnv)) {
    return dispatchToIsolatedEmailSink({
      provider: 'resend',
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

  const apiKey = getEnvValue(platformEnv, 'RESEND_API_KEY') || privateEnv.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('[RESEND_NOT_CONFIGURED]');
    return {
      success: false,
      status: 500,
      provider: 'resend',
      error: 'RESEND_API_KEY não configurado',
      deliveryStage: 'FAILED',
      sentToNetwork: false,
      failureKind: 'PRE_ACCEPTANCE_CONFIG'
    };
  }

  const safeIdempotency = idempotencyKey
    ? String(idempotencyKey)
        .trim()
        .replace(/[^a-zA-Z0-9._:/-]/g, '-')
        .slice(0, 256)
    : undefined;

  const body: Record<string, any> = {
    from: formatResendFrom(senderName, senderEmail),
    to: [toEmail],
    subject,
    html: htmlContent,
    text: textContent?.trim() ? textContent : derivePlainTextFallback(htmlContent)
  };
  if (customHeaders && Object.keys(customHeaders).length > 0) {
    body.headers = customHeaders;
  }

  const startedAt = Date.now();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(safeIdempotency ? { 'Idempotency-Key': safeIdempotency } : {})
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    clearTimeout(timeout);

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const data: any = await res.json().catch(() => ({}));

    if (res.ok) {
      const msgId = typeof data?.id === 'string' && data.id.trim() ? data.id.trim() : undefined;
      return {
        success: true,
        status: res.status,
        provider: 'resend',
        messageId: msgId,
        deliveryStage: 'PROVIDER_ACCEPTED',
        latencyMs,
        sentToNetwork: true
      };
    }

    const rawName = String(data?.name || '').toLowerCase();
    const rawMsg = String(data?.message || '').toLowerCase();

    if (res.status === 429) {
      const isQuotaExceeded =
        rawName.includes('quota') || /(daily_quota_exceeded|monthly_quota_exceeded|quota|daily limit|monthly limit)/.test(rawMsg);
      const retryAfterSeconds = parseRetryAfterSeconds(res, isQuotaExceeded ? 1800 : 10);
      console.warn('[RESEND_429]', { isQuotaExceeded, retryAfterSeconds });
      return {
        success: false,
        status: 429,
        provider: 'resend',
        error: isQuotaExceeded
          ? `Cota do Resend esgotada (HTTP 429); retentar em ${retryAfterSeconds}s`
          : `Resend rate limit (HTTP 429); aguardar ${retryAfterSeconds}s`,
        isRateLimit: !isQuotaExceeded,
        isQuotaExhausted: isQuotaExceeded,
        retryAfterSeconds,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: isQuotaExceeded ? 'PRE_ACCEPTANCE_QUOTA' : 'PRE_ACCEPTANCE_RATE_LIMIT'
      };
    }

    if (res.status === 401 || res.status === 403) {
      const isDomainUnverified = /(domain|not verified|verify)/.test(rawMsg);
      console.error('[RESEND_AUTH_ERROR]', { status: res.status, isDomainUnverified });
      return {
        success: false,
        status: res.status,
        provider: 'resend',
        error: isDomainUnverified ? 'Domínio não verificado no Resend' : 'Chave RESEND_API_KEY inválida ou sem permissão',
        isDomainUnverified,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: isDomainUnverified ? 'PRE_ACCEPTANCE_DOMAIN' : 'PRE_ACCEPTANCE_AUTH'
      };
    }

    const isDomainUnverified = res.status === 422 && /(domain|verify|from)/.test(rawMsg);
    const isPermanent4xx = (res.status === 400 || res.status === 422) && !isDomainUnverified;

    console.error('[RESEND_ERROR]', { status: res.status, isDomainUnverified });
    return {
      success: false,
      status: res.status,
      provider: 'resend',
      error: `Resend API retornou HTTP ${res.status}`,
      isDomainUnverified,
      isPermanentFailure: isPermanent4xx,
      deliveryStage: isPermanent4xx ? 'FAILED' : 'RETRYABLE',
      latencyMs,
      sentToNetwork: true,
      failureKind:
        res.status >= 500
          ? 'AMBIGUOUS_NETWORK_OR_5XX'
          : isDomainUnverified
            ? 'PRE_ACCEPTANCE_DOMAIN'
            : 'PERMANENT_4XX'
    };
  } catch (err: any) {
    const aborted = err?.name === 'AbortError';
    console.error('[RESEND_EXCEPTION]', aborted ? 'AbortError' : 'request_failed');
    return {
      success: false,
      status: aborted ? 504 : 500,
      provider: 'resend',
      error: aborted ? 'Timeout ao enviar e-mail pelo Resend' : 'Erro de comunicação ao enviar e-mail pelo Resend',
      deliveryStage: 'RETRYABLE',
      latencyMs: Math.max(0, Date.now() - startedAt),
      sentToNetwork: true,
      failureKind: 'AMBIGUOUS_NETWORK_OR_5XX'
    };
  }
}
