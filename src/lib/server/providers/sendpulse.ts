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

export interface SendSendPulseEmailParams {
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

export interface SendPulseAccountHealthSnapshot {
  ok: boolean;
  configured: boolean;
  domainVerified: boolean;
  sendersCount: number | null;
  checkedAt: string;
  status?: number;
  cached?: boolean;
}

let cachedToken: { token: string; expiresAt: number } | null = null;
let cachedHealth: { expiresAt: number; snapshot: SendPulseAccountHealthSnapshot } | null = null;
const HEALTH_CACHE_TTL_MS = 60_000;

export function clearSendPulseHealthCache(): void {
  cachedHealth = null;
  cachedToken = null;
}

export function utf8ToBase64(value: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(value, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function derivePlainTextFallback(html: string): string {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

type SendPulseTokenResolution =
  | { ok: true; token: string }
  | { ok: false; reason: 'missing_credentials' | 'oauth_rate_limit' | 'oauth_error'; status: number; retryAfterSeconds?: number };

async function resolveSendPulseAccessToken(platformEnv?: any): Promise<SendPulseTokenResolution> {
  const staticKey = getEnvValue(platformEnv, 'SENDPULSE_API_KEY') || privateEnv.SENDPULSE_API_KEY;
  if (staticKey) return { ok: true, token: staticKey };

  const clientId = getEnvValue(platformEnv, 'SENDPULSE_CLIENT_ID') || privateEnv.SENDPULSE_CLIENT_ID;
  const clientSecret = getEnvValue(platformEnv, 'SENDPULSE_CLIENT_SECRET') || privateEnv.SENDPULSE_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return { ok: false, reason: 'missing_credentials', status: 500 };
  }

  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now) {
    return { ok: true, token: cachedToken.token };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch('https://api.sendpulse.com/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret
      }),
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (res.status === 429) {
      return {
        ok: false,
        reason: 'oauth_rate_limit',
        status: 429,
        retryAfterSeconds: parseRetryAfterSeconds(res, 60)
      };
    }
    if (!res.ok) {
      return { ok: false, reason: 'oauth_error', status: res.status };
    }
    const data: any = await res.json().catch(() => ({}));
    if (!data?.access_token) {
      return { ok: false, reason: 'oauth_error', status: 502 };
    }
    const ttlSec = Math.max(60, Number(data?.expires_in || 3600) - 60);
    cachedToken = { token: String(data.access_token), expiresAt: now + ttlSec * 1000 };
    return { ok: true, token: cachedToken.token };
  } catch {
    return { ok: false, reason: 'oauth_error', status: 500 };
  }
}

export async function getSendPulseAccountHealth({
  forceRefresh = false,
  platformEnv
}: {
  forceRefresh?: boolean;
  platformEnv?: any;
} = {}): Promise<SendPulseAccountHealthSnapshot> {
  const now = Date.now();
  if (!forceRefresh && cachedHealth && cachedHealth.expiresAt > now) {
    return { ...cachedHealth.snapshot, cached: true };
  }

  const base = (partial: Partial<SendPulseAccountHealthSnapshot>): SendPulseAccountHealthSnapshot => ({
    ok: false,
    configured: false,
    domainVerified: false,
    sendersCount: null,
    checkedAt: new Date().toISOString(),
    ...partial
  });

  if (isEmailSinkEnabled(platformEnv) || (isAutomatedTestRuntime() && !isFetchMocked())) {
    return base({ ok: true, configured: true, domainVerified: true, status: 200 });
  }

  const tokenRes = await resolveSendPulseAccessToken(platformEnv);
  if (!tokenRes.ok) {
    return base({ ok: false, configured: tokenRes.reason !== 'missing_credentials', status: tokenRes.status });
  }
  const token = tokenRes.token;

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch('https://api.sendpulse.com/smtp/senders', {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`
      },
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (!res.ok) {
      const snap = base({ ok: false, configured: true, status: res.status });
      cachedHealth = { expiresAt: now + 15_000, snapshot: snap };
      return snap;
    }

    const list: any = await res.json().catch(() => []);
    const senders = Array.isArray(list) ? list.map((s) => String(s || '').toLowerCase()) : [];
    const targetFrom = (
      getEnvValue(platformEnv, 'SENDPULSE_FROM_EMAIL') ||
      privateEnv.SENDPULSE_FROM_EMAIL ||
      'noreply@projectnox.org'
    ).toLowerCase();
    const targetDomain = targetFrom.split('@').pop() || 'projectnox.org';
    const domainVerified = senders.some((s) => s === targetFrom || s.endsWith(`@${targetDomain}`));

    const snap = base({
      ok: true,
      configured: true,
      domainVerified,
      sendersCount: senders.length,
      status: res.status
    });
    cachedHealth = { expiresAt: now + HEALTH_CACHE_TTL_MS, snapshot: snap };
    return snap;
  } catch {
    return base({ ok: false, configured: true, status: 500 });
  }
}

export async function sendSendPulseEmail(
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
  }: SendSendPulseEmailParams,
  platformEnv?: any
): Promise<ProviderSendResult> {
  const senderEmail =
    fromEmail ||
    getEnvValue(platformEnv, 'SENDPULSE_FROM_EMAIL') ||
    privateEnv.SENDPULSE_FROM_EMAIL ||
    getEnvValue(platformEnv, 'BREVO_FROM_EMAIL') ||
    privateEnv.BREVO_FROM_EMAIL ||
    'noreply@projectnox.org';
  const senderName =
    fromName ||
    getEnvValue(platformEnv, 'SENDPULSE_FROM_NAME') ||
    privateEnv.SENDPULSE_FROM_NAME ||
    getEnvValue(platformEnv, 'BREVO_FROM_NAME') ||
    privateEnv.BREVO_FROM_NAME ||
    'Project Nox';

  if (isEmailSinkEnabled(platformEnv)) {
    return dispatchToIsolatedEmailSink({
      provider: 'sendpulse',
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

  const guardBlock = evaluateOutboundEmailGuard({
    provider: 'sendpulse',
    toEmail,
    subject,
    tags,
    customHeaders
  });
  if (guardBlock) return guardBlock;

  const tokenRes = await resolveSendPulseAccessToken(platformEnv);
  if (!tokenRes.ok) {
    console.error('[SENDPULSE] Falha ao obter credencial API/OAuth.', { reason: tokenRes.reason, status: tokenRes.status });
    return {
      success: false,
      status: tokenRes.status,
      provider: 'sendpulse',
      error:
        tokenRes.reason === 'missing_credentials'
          ? 'Credencial API da SendPulse ausente'
          : 'Falha temporária ao autenticar na API da SendPulse',
      isRateLimit: tokenRes.reason === 'oauth_rate_limit',
      retryAfterSeconds: tokenRes.retryAfterSeconds ?? 120,
      isPermanentFailure: false,
      deliveryStage: 'RETRYABLE',
      sentToNetwork: false,
      failureKind:
        tokenRes.reason === 'oauth_rate_limit'
          ? 'PRE_ACCEPTANCE_RATE_LIMIT'
          : tokenRes.reason === 'missing_credentials'
            ? 'PRE_ACCEPTANCE_CONFIG'
            : 'PRE_ACCEPTANCE_AUTH'
    };
  }
  const token = tokenRes.token;

  const resolvedText = textContent && textContent.trim().length > 0 ? textContent : derivePlainTextFallback(htmlContent);
  const emailPayload: Record<string, unknown> = {
    html: utf8ToBase64(htmlContent),
    text: resolvedText,
    subject,
    from: {
      name: senderName,
      email: senderEmail
    },
    to: [
      {
        name: toName || toEmail,
        email: toEmail
      }
    ]
  };
  if (customHeaders && Object.keys(customHeaders).length > 0) {
    emailPayload.headers = customHeaders;
  }
  const payload = { email: emailPayload };

  const startedAt = Date.now();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    const res = await fetch('https://api.sendpulse.com/smtp/emails', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timeout);
    const latencyMs = Date.now() - startedAt;

    const data: any = await res.json().catch(() => ({}));

    if (res.status === 200 || res.status === 201 || res.status === 202) {
      if (data?.result === false) {
        const rawErr = String(data?.message || data?.error || '').toLowerCase();
        const isDomainUnverified = /(sender|domain|allowed|verified|dkim|spf|from)/.test(rawErr);
        console.error('[SENDPULSE_LOGICAL_REJECT]', { status: res.status, isDomainUnverified });
        return {
          success: false,
          status: 422,
          provider: 'sendpulse',
          error: isDomainUnverified
            ? 'Domínio ou remetente ainda não verificado no SMTP SendPulse'
            : 'Envio recusado pela SendPulse',
          isDomainUnverified,
          isPermanentFailure: !isDomainUnverified,
          retryAfterSeconds: isDomainUnverified ? 900 : undefined,
          deliveryStage: isDomainUnverified ? 'RETRYABLE' : 'FAILED',
          latencyMs,
          sentToNetwork: true,
          failureKind: isDomainUnverified ? 'PRE_ACCEPTANCE_DOMAIN' : 'PERMANENT_4XX'
        };
      }

      const msgId = data?.id || data?.data?.id || data?.message_id;
      return {
        success: true,
        status: res.status,
        provider: 'sendpulse',
        messageId: msgId ? String(msgId) : undefined,
        deliveryStage: 'PROVIDER_ACCEPTED',
        latencyMs,
        sentToNetwork: true
      };
    }

    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(res, 600);
      console.warn('[SENDPULSE_429]', { retryAfterSeconds });
      return {
        success: false,
        status: 429,
        provider: 'sendpulse',
        error: 'Rate limit ou limite horário da SendPulse excedido (HTTP 429)',
        isRateLimit: true,
        retryAfterSeconds,
        isPermanentFailure: false,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_RATE_LIMIT'
      };
    }

    if (res.status === 401) {
      cachedToken = null;
      console.error('[SENDPULSE_AUTH_ERROR]', { status: 401 });
      return {
        success: false,
        status: 401,
        provider: 'sendpulse',
        error: 'Credencial ou token OAuth da SendPulse rejeitado (HTTP 401)',
        isPermanentFailure: false,
        retryAfterSeconds: 120,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_AUTH'
      };
    }

    const rawMsg = String(data?.message || data?.error || '').toLowerCase();
    const isQuota =
      res.status === 402 ||
      (res.status === 403 && /(limit|quota|credit|hourly|daily)/.test(rawMsg));
    const isDomainUnverified =
      (res.status === 400 || res.status === 403 || res.status === 422) &&
      /(sender|domain|allowed|verified|dkim|spf|from)/.test(rawMsg);

    if (isQuota) {
      console.warn('[SENDPULSE_QUOTA_EXHAUSTED]', { status: res.status });
      return {
        success: false,
        status: res.status,
        provider: 'sendpulse',
        error: `Limite de envio da SendPulse atingido (HTTP ${res.status})`,
        isRateLimit: true,
        isQuotaExhausted: true,
        retryAfterSeconds: 900,
        isPermanentFailure: false,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_QUOTA'
      };
    }

    console.error('[SENDPULSE_ERROR]', { status: res.status, isDomainUnverified });
    const isPermanent = !isDomainUnverified && (res.status === 400 || res.status === 422);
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
      provider: 'sendpulse',
      error: isDomainUnverified
        ? `Domínio ou remetente ainda não verificado no SMTP SendPulse (HTTP ${res.status})`
        : `Falha no envio pela SendPulse (HTTP ${res.status})`,
      isDomainUnverified,
      isPermanentFailure: isPermanent,
      retryAfterSeconds: isDomainUnverified ? 900 : undefined,
      deliveryStage: isPermanent ? 'FAILED' : 'RETRYABLE',
      latencyMs,
      sentToNetwork: true,
      failureKind
    };
  } catch (err: any) {
    const latencyMs = Date.now() - startedAt;
    const aborted = err?.name === 'AbortError';
    console.error('[SENDPULSE_EXCEPTION]', aborted ? 'AbortError' : 'request_failed');
    return {
      success: false,
      status: 500,
      provider: 'sendpulse',
      error: aborted ? 'Timeout na conexão com a SendPulse' : 'Falha de rede ao contatar a SendPulse',
      isPermanentFailure: false,
      deliveryStage: 'RETRYABLE',
      latencyMs,
      sentToNetwork: true,
      failureKind: 'AMBIGUOUS_NETWORK_OR_5XX'
    };
  }
}

export async function querySendPulseEmailStatus({
  messageId,
  toEmail,
  limit = 20,
  platformEnv
}: {
  messageId?: string | null;
  toEmail?: string | null;
  limit?: number;
  platformEnv?: any;
}): Promise<{ ok: true; items: any[] } | { ok: false; status: number }> {
  const tokenRes = await resolveSendPulseAccessToken(platformEnv);
  if (!tokenRes.ok) return { ok: false, status: tokenRes.status };

  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${tokenRes.token}`
  };

  try {
    if (messageId) {
      const res = await fetch(`https://api.sendpulse.com/smtp/emails/${encodeURIComponent(messageId)}`, { headers });
      if (!res.ok) return { ok: false, status: res.status };
      const data: any = await res.json().catch(() => null);
      if (!data) return { ok: true, items: [] };
      return { ok: true, items: Array.isArray(data) ? data : [data] };
    }

    const params = new URLSearchParams();
    params.set('limit', String(Math.max(1, Math.min(limit, 100))));
    if (toEmail) params.set('recipient', toEmail);
    const res = await fetch(`https://api.sendpulse.com/smtp/emails?${params.toString()}`, { headers });
    if (!res.ok) return { ok: false, status: res.status };
    const data: any = await res.json().catch(() => []);
    return { ok: true, items: Array.isArray(data) ? data : [] };
  } catch {
    return { ok: false, status: 500 };
  }
}
