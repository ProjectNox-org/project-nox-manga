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

export interface SendMailjetEmailParams {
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

export interface MailjetAccountHealthSnapshot {
  ok: boolean;
  configured: boolean;
  domainVerified: boolean;
  storedContactsCount: number | null;
  storedContactsLimit: number;
  contactQuotaStatus: 'ok' | 'warning' | 'critical' | 'unknown';
  checkedAt: string;
  status?: number;
  cached?: boolean;
}

const MAILJET_FREE_CONTACT_LIMIT = 1000;
const MAILJET_WARNING_THRESHOLD = 750;
const MAILJET_CRITICAL_THRESHOLD = 900;

let cachedHealth: { expiresAt: number; snapshot: MailjetAccountHealthSnapshot } | null = null;
const HEALTH_CACHE_TTL_MS = 60_000;

export function clearMailjetHealthCache(): void {
  cachedHealth = null;
}

function buildMailjetBasicAuth(apiKey: string, secretKey: string): string {
  const raw = `${apiKey}:${secretKey}`;
  if (typeof Buffer !== 'undefined') {
    return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
  }
  const bytes = new TextEncoder().encode(raw);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

function resolveMailjetCredentials(platformEnv?: any): {
  apiKey: string;
  secretKey: string;
  fromEmail: string;
  fromName: string;
} {
  let apiKey = (getEnvValue(platformEnv, 'MAILJET_API_KEY') || privateEnv.MAILJET_API_KEY || '').trim();
  let secretKey = (getEnvValue(platformEnv, 'MAILJET_SECRET_KEY') || privateEnv.MAILJET_SECRET_KEY || '').trim();
  if (apiKey.includes(':') && !secretKey) {
    const idx = apiKey.indexOf(':');
    secretKey = apiKey.slice(idx + 1).trim();
    apiKey = apiKey.slice(0, idx).trim();
  }
  const fromEmail =
    getEnvValue(platformEnv, 'MAILJET_FROM_EMAIL') || privateEnv.MAILJET_FROM_EMAIL || 'noreply@projectnox.org';
  const fromName =
    getEnvValue(platformEnv, 'MAILJET_FROM_NAME') || privateEnv.MAILJET_FROM_NAME || 'Project Nox';
  return { apiKey, secretKey, fromEmail, fromName };
}

function derivePlainTextFallback(html: string): string {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyMailjetContactQuota(count: number | null): 'ok' | 'warning' | 'critical' | 'unknown' {
  if (count === null || !Number.isFinite(count)) return 'unknown';
  if (count >= MAILJET_CRITICAL_THRESHOLD) return 'critical';
  if (count >= MAILJET_WARNING_THRESHOLD) return 'warning';
  return 'ok';
}

export async function getMailjetAccountHealth({
  forceRefresh = false,
  platformEnv
}: {
  forceRefresh?: boolean;
  platformEnv?: any;
} = {}): Promise<MailjetAccountHealthSnapshot> {
  const now = Date.now();
  if (!forceRefresh && cachedHealth && cachedHealth.expiresAt > now) {
    return { ...cachedHealth.snapshot, cached: true };
  }

  const base = (partial: Partial<MailjetAccountHealthSnapshot>): MailjetAccountHealthSnapshot => ({
    ok: false,
    configured: false,
    domainVerified: false,
    storedContactsCount: null,
    storedContactsLimit: MAILJET_FREE_CONTACT_LIMIT,
    contactQuotaStatus: 'unknown',
    checkedAt: new Date().toISOString(),
    ...partial
  });

  if (isEmailSinkEnabled(platformEnv) || (isAutomatedTestRuntime() && !isFetchMocked())) {
    return base({
      ok: true,
      configured: true,
      domainVerified: true,
      storedContactsCount: 0,
      contactQuotaStatus: 'ok',
      status: 200
    });
  }

  const { apiKey, secretKey, fromEmail } = resolveMailjetCredentials(platformEnv);
  if (!apiKey || !secretKey) {
    return base({ ok: false, configured: false, status: 500 });
  }

  const auth = buildMailjetBasicAuth(apiKey, secretKey);
  const targetDomain = (fromEmail.split('@').pop() || 'projectnox.org').toLowerCase();

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const [dnsRes, contactRes] = await Promise.all([
      fetch('https://api.mailjet.com/v3/REST/dns', {
        headers: { Accept: 'application/json', Authorization: auth },
        signal: controller.signal
      }),
      fetch('https://api.mailjet.com/v3/REST/contact?Limit=1&CountOnly=1', {
        headers: { Accept: 'application/json', Authorization: auth },
        signal: controller.signal
      })
    ]);
    clearTimeout(timeout);

    if (!dnsRes.ok) {
      const snap = base({ ok: false, configured: true, status: dnsRes.status });
      cachedHealth = { expiresAt: now + 15_000, snapshot: snap };
      return snap;
    }

    const dnsData: any = await dnsRes.json().catch(() => ({}));
    const dnsList = Array.isArray(dnsData?.Data) ? dnsData.Data : [];
    const domainEntry = dnsList.find((d: any) => String(d?.Domain || '').toLowerCase() === targetDomain);
    const domainVerified = Boolean(
      domainEntry &&
        String(domainEntry.SPFStatus || '').toUpperCase() === 'OK' &&
        String(domainEntry.DKIMStatus || '').toUpperCase() === 'OK'
    );

    let storedContactsCount: number | null = null;
    if (contactRes.ok) {
      const contactData: any = await contactRes.json().catch(() => ({}));
      const rawTotal = contactData?.Total ?? contactData?.Count;
      if (typeof rawTotal === 'number' && Number.isFinite(rawTotal)) {
        storedContactsCount = rawTotal;
      }
    }

    const contactQuotaStatus = classifyMailjetContactQuota(storedContactsCount);
    if (contactQuotaStatus === 'critical' || contactQuotaStatus === 'warning') {
      console.warn('[MAILJET_CONTACTS_QUOTA_ALERT]', {
        storedContactsCount,
        storedContactsLimit: MAILJET_FREE_CONTACT_LIMIT,
        contactQuotaStatus
      });
    }

    const snap = base({
      ok: true,
      configured: true,
      domainVerified,
      storedContactsCount,
      contactQuotaStatus,
      status: dnsRes.status
    });
    cachedHealth = { expiresAt: now + HEALTH_CACHE_TTL_MS, snapshot: snap };
    return snap;
  } catch {
    return base({ ok: false, configured: true, status: 500 });
  }
}

export async function queryMailjetMessageStatus({
  messageId,
  customId,
  platformEnv
}: {
  messageId?: string | null;
  customId?: string | null;
  platformEnv?: any;
}): Promise<{ ok: boolean; status?: string; delivered?: boolean; messageId?: string }> {
  const id = String(messageId || '').trim();
  const cleanCustomId = String(customId || '').trim().slice(0, 64);
  const endpoint = /^\d+$/.test(id)
    ? `https://api.mailjet.com/v3/REST/message/${id}`
    : cleanCustomId
      ? `https://api.mailjet.com/v3/REST/message?CustomID=${encodeURIComponent(cleanCustomId)}`
      : null;
  if (!endpoint) return { ok: false };

  const { apiKey, secretKey } = resolveMailjetCredentials(platformEnv);
  if (!apiKey || !secretKey) return { ok: false };

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(endpoint, {
      headers: {
        Accept: 'application/json',
        Authorization: buildMailjetBasicAuth(apiKey, secretKey)
      },
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (!res.ok) return { ok: false };
    const data: any = await res.json().catch(() => ({}));
    const row = Array.isArray(data?.Data) ? data.Data[0] : null;
    const rawStatus = String(row?.Status || '').trim().toLowerCase();
    const resolvedId = row?.ID !== undefined && row?.ID !== null ? String(row.ID).trim() : id || undefined;
    return {
      ok: Boolean(row),
      status: rawStatus || undefined,
      delivered: rawStatus === 'sent',
      messageId: resolvedId
    };
  } catch {
    return { ok: false };
  }
}

export async function sendMailjetEmail(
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
  }: SendMailjetEmailParams,
  platformEnv?: any
): Promise<ProviderSendResult> {
  const blocked = evaluateOutboundEmailGuard({
    provider: 'mailjet',
    toEmail,
    subject,
    tags,
    customHeaders
  });
  if (blocked) return blocked;

  const creds = resolveMailjetCredentials(platformEnv);
  const senderEmail = fromEmail || creds.fromEmail;
  const senderName = fromName || creds.fromName;

  if (isEmailSinkEnabled(platformEnv)) {
    return dispatchToIsolatedEmailSink({
      provider: 'mailjet',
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

  if (!creds.apiKey || !creds.secretKey) {
    console.warn('[MAILJET_NOT_CONFIGURED]');
    return {
      success: false,
      status: 500,
      provider: 'mailjet',
      error: 'MAILJET_API_KEY ou MAILJET_SECRET_KEY não configurado',
      deliveryStage: 'FAILED',
      sentToNetwork: false,
      failureKind: 'PRE_ACCEPTANCE_CONFIG'
    };
  }

  const normalizedCustomId = idempotencyKey ? String(idempotencyKey).trim().slice(0, 64) : undefined;
  const message: Record<string, any> = {
    From: { Email: senderEmail, Name: senderName },
    To: [{ Email: toEmail, Name: toName || toEmail }],
    Subject: subject,
    HTMLPart: htmlContent,
    TextPart: textContent?.trim() ? textContent : derivePlainTextFallback(htmlContent),
    TrackOpens: 'disabled',
    TrackClicks: 'disabled',
    ...(normalizedCustomId ? { CustomID: normalizedCustomId } : {}),
    ...(customHeaders && Object.keys(customHeaders).length > 0 ? { Headers: customHeaders } : {})
  };

  const startedAt = Date.now();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    const res = await fetch('https://api.mailjet.com/v3.1/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: buildMailjetBasicAuth(creds.apiKey, creds.secretKey)
      },
      body: JSON.stringify({ Messages: [message] }),
      signal: controller.signal
    });
    clearTimeout(timeout);

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const data: any = await res.json().catch(() => ({}));
    const firstMsg = Array.isArray(data?.Messages) ? data.Messages[0] : null;
    const msgStatus = String(firstMsg?.Status || '').trim().toLowerCase();

    if (res.ok) {
      if (msgStatus && msgStatus !== 'success') {
        const firstErr = Array.isArray(firstMsg?.Errors) ? firstMsg.Errors[0] : null;
        const errCode = Number(firstErr?.ErrorCode || 0);
        const errMsg = String(firstErr?.ErrorMessage || data?.ErrorMessage || '').toLowerCase();
        const isDomainUnverified = /(sender|domain|verify|dkim|spf|from|activate)/.test(errMsg);
        const isQuotaExhausted = /(quota|limit|credit|exceeded|hold|contacts)/.test(errMsg);
        console.error('[MAILJET_LOGICAL_REJECT]', { status: res.status, errCode, isDomainUnverified, isQuotaExhausted });
        return {
          success: false,
          status: firstErr?.StatusCode || res.status,
          provider: 'mailjet',
          error: isQuotaExhausted ? 'Mailjet rejeitou envio por limite/cota da conta' : 'Mailjet rejeitou o envio no payload',
          isDomainUnverified,
          isQuotaExhausted,
          isPermanentFailure: !isDomainUnverified && !isQuotaExhausted && firstErr?.StatusCode === 400,
          deliveryStage: isDomainUnverified || isQuotaExhausted ? 'RETRYABLE' : 'FAILED',
          latencyMs,
          sentToNetwork: true,
          failureKind: isQuotaExhausted
            ? 'PRE_ACCEPTANCE_QUOTA'
            : isDomainUnverified
              ? 'PRE_ACCEPTANCE_DOMAIN'
              : 'PERMANENT_4XX'
        };
      }

      const rawId = firstMsg?.To?.[0]?.MessageID ?? firstMsg?.To?.[0]?.MessageUUID;
      return {
        success: true,
        status: res.status,
        provider: 'mailjet',
        messageId: rawId !== undefined && rawId !== null && String(rawId).trim() ? String(rawId).trim() : undefined,
        deliveryStage: 'PROVIDER_ACCEPTED',
        latencyMs,
        sentToNetwork: true
      };
    }

    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(res, 60);
      console.warn('[MAILJET_429]', { retryAfterSeconds });
      return {
        success: false,
        status: 429,
        provider: 'mailjet',
        error: `Mailjet rate limit (HTTP 429); aguardar ${retryAfterSeconds}s`,
        isRateLimit: true,
        retryAfterSeconds,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_RATE_LIMIT'
      };
    }

    if (res.status === 401) {
      console.error('[MAILJET_AUTH_ERROR]', { status: 401 });
      return {
        success: false,
        status: 401,
        provider: 'mailjet',
        error: 'Credencial MAILJET_API_KEY/MAILJET_SECRET_KEY inválida ou não autorizada',
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_AUTH'
      };
    }

    const rawMsg = String(data?.ErrorMessage || data?.message || '').toLowerCase();
    const isQuotaExhausted = res.status === 402 || (res.status === 403 && /(quota|limit|credit|hold|contacts|suspended|plan)/.test(rawMsg));
    const isDomainUnverified = (res.status === 400 || res.status === 403) && /(sender|domain|verify|verified|dkim|spf|from|active)/.test(rawMsg);
    const isConfigOrAuth = res.status === 403 && !isQuotaExhausted;
    const isPermanent4xx = res.status === 400 && !isDomainUnverified;

    console.error('[MAILJET_ERROR]', { status: res.status, isQuotaExhausted, isDomainUnverified });
    return {
      success: false,
      status: res.status,
      provider: 'mailjet',
      error: `Mailjet API retornou HTTP ${res.status}`,
      isQuotaExhausted,
      isDomainUnverified,
      isPermanentFailure: isPermanent4xx,
      retryAfterSeconds: isQuotaExhausted ? 1800 : undefined,
      deliveryStage: isPermanent4xx ? 'FAILED' : 'RETRYABLE',
      latencyMs,
      sentToNetwork: true,
      failureKind:
        res.status >= 500
          ? 'AMBIGUOUS_NETWORK_OR_5XX'
          : isQuotaExhausted
            ? 'PRE_ACCEPTANCE_QUOTA'
            : isDomainUnverified
              ? 'PRE_ACCEPTANCE_DOMAIN'
              : isConfigOrAuth
                ? 'PRE_ACCEPTANCE_AUTH'
                : 'PERMANENT_4XX'
    };
  } catch (err: any) {
    const aborted = err?.name === 'AbortError';
    const causeCode = typeof err?.cause?.code === 'string' ? err.cause.code.slice(0, 32) : null;
    console.error('[MAILJET_EXCEPTION]', aborted ? 'AbortError' : causeCode || 'request_failed');
    return {
      success: false,
      status: aborted ? 504 : 500,
      provider: 'mailjet',
      error: aborted ? 'Timeout ao enviar e-mail pelo Mailjet' : 'Erro de comunicação ao enviar e-mail pelo Mailjet',
      deliveryStage: 'RETRYABLE',
      latencyMs: Math.max(0, Date.now() - startedAt),
      sentToNetwork: true,
      failureKind: 'AMBIGUOUS_NETWORK_OR_5XX'
    };
  }
}
