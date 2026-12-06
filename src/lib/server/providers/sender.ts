import { env as privateEnv } from '$env/dynamic/private';
import {
  dispatchToIsolatedEmailSink,
  evaluateOutboundEmailGuard,
  getEnvValue,
  isEmailSinkEnabled,
  isFetchMocked,
  isAutomatedTestRuntime,
  parseRetryAfterSeconds,
  type ProviderSendResult
} from '../email-guard';

export interface SendSenderEmailParams {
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

export interface SenderAccountHealthSnapshot {
  ok: boolean;
  configured: boolean;
  domainVerified: boolean;
  domainsCount: number | null;
  rateLimitRemaining: number | null;
  checkedAt: string;
  status?: number;
  cached?: boolean;
}

let cachedHealth: { expiresAt: number; snapshot: SenderAccountHealthSnapshot } | null = null;
const HEALTH_CACHE_TTL_MS = 60_000;

export function clearSenderHealthCache(): void {
  cachedHealth = null;
}

export async function getSenderAccountHealth({
  forceRefresh = false,
  platformEnv
}: {
  forceRefresh?: boolean;
  platformEnv?: any;
} = {}): Promise<SenderAccountHealthSnapshot> {
  const now = Date.now();
  if (!forceRefresh && cachedHealth && cachedHealth.expiresAt > now) {
    return { ...cachedHealth.snapshot, cached: true };
  }

  const base = (partial: Partial<SenderAccountHealthSnapshot>): SenderAccountHealthSnapshot => ({
    ok: false,
    configured: false,
    domainVerified: false,
    domainsCount: null,
    rateLimitRemaining: null,
    checkedAt: new Date().toISOString(),
    ...partial
  });

  if (isEmailSinkEnabled(platformEnv) || (isAutomatedTestRuntime() && !isFetchMocked())) {
    return base({ ok: true, configured: true, domainVerified: true, status: 200 });
  }

  const apiKey = getEnvValue(platformEnv, 'SENDER_API_KEY') || privateEnv.SENDER_API_KEY;
  if (!apiKey) {
    return base({ ok: false, configured: false, status: 500 });
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const res = await fetch('https://api.sender.net/v2/domains', {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      signal: controller.signal
    });
    clearTimeout(timeout);

    const remainingHeader = res.headers.get('x-ratelimit-remaining');
    const rateLimitRemaining = remainingHeader !== null && Number.isFinite(Number(remainingHeader))
      ? Number(remainingHeader)
      : null;

    if (!res.ok) {
      const snap = base({ ok: false, configured: true, rateLimitRemaining, status: res.status });
      cachedHealth = { expiresAt: now + 15_000, snapshot: snap };
      return snap;
    }

    const body: any = await res.json().catch(() => ({}));
    const domains: any[] = Array.isArray(body?.data) ? body.data : [];
    const targetDomain = (getEnvValue(platformEnv, 'SENDER_FROM_EMAIL') || privateEnv.SENDER_FROM_EMAIL || 'projectnox.org')
      .split('@')
      .pop()
      ?.toLowerCase();
    const domainVerified = domains.some((d: any) => {
      const name = String(d?.domain || d?.name || '').toLowerCase();
      const verified = d?.verified === true || d?.status === 'verified' || d?.dkim_verified === true;
      return (!targetDomain || name === targetDomain) && verified;
    });

    const snap = base({
      ok: true,
      configured: true,
      domainVerified,
      domainsCount: domains.length,
      rateLimitRemaining,
      status: res.status
    });
    cachedHealth = { expiresAt: now + HEALTH_CACHE_TTL_MS, snapshot: snap };
    return snap;
  } catch {
    return base({ ok: false, configured: true, status: 500 });
  }
}

export async function sendSenderEmail(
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
  }: SendSenderEmailParams,
  platformEnv?: any
): Promise<ProviderSendResult> {
  const apiKey = getEnvValue(platformEnv, 'SENDER_API_KEY') || privateEnv.SENDER_API_KEY;
  const senderEmail =
    fromEmail ||
    getEnvValue(platformEnv, 'SENDER_FROM_EMAIL') ||
    privateEnv.SENDER_FROM_EMAIL ||
    getEnvValue(platformEnv, 'BREVO_FROM_EMAIL') ||
    privateEnv.BREVO_FROM_EMAIL ||
    'noreply@projectnox.org';
  const senderName =
    fromName ||
    getEnvValue(platformEnv, 'SENDER_FROM_NAME') ||
    privateEnv.SENDER_FROM_NAME ||
    getEnvValue(platformEnv, 'BREVO_FROM_NAME') ||
    privateEnv.BREVO_FROM_NAME ||
    'Project Nox';

  if (isEmailSinkEnabled(platformEnv)) {
    return dispatchToIsolatedEmailSink({
      provider: 'sender',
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
    provider: 'sender',
    toEmail,
    subject,
    tags,
    customHeaders
  });
  if (guardBlock) return guardBlock;

  if (!apiKey) {
    console.error('[SENDER] SENDER_API_KEY não configurada no ambiente.');
    return {
      success: false,
      status: 500,
      provider: 'sender',
      error: 'Chave API do Sender ausente',
      isPermanentFailure: false,
      deliveryStage: 'RETRYABLE',
      sentToNetwork: false,
      failureKind: 'PRE_ACCEPTANCE_CONFIG'
    };
  }

  const payload: Record<string, unknown> = {
    from: { email: senderEmail, name: senderName },
    to: { email: toEmail, name: toName || toEmail },
    subject,
    html: htmlContent
  };
  if (textContent && textContent.trim().length > 0) {
    payload.text = textContent;
  }
  if (customHeaders && Object.keys(customHeaders).length > 0) {
    payload.headers = customHeaders;
  }

  const startedAt = Date.now();
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    const res = await fetch('https://api.sender.net/v2/message/send', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    clearTimeout(timeout);
    const latencyMs = Date.now() - startedAt;

    const data: any = await res.json().catch(() => ({}));

    if (res.status === 200 || res.status === 201 || res.status === 202) {
      if (data?.success === false) {
        const rawErr = String(data?.message || data?.error || '').toLowerCase();
        const isDomainUnverified = /(domain|verify|verified|sender|dkim|spf|from)/.test(rawErr);
        console.error('[SENDER_LOGICAL_REJECT]', { status: res.status, isDomainUnverified });
        return {
          success: false,
          status: 422,
          provider: 'sender',
          error: isDomainUnverified
            ? 'Domínio remetente ainda não verificado no Sender'
            : 'Envio recusado pelo Sender',
          isDomainUnverified,
          isPermanentFailure: !isDomainUnverified,
          retryAfterSeconds: isDomainUnverified ? 900 : undefined,
          deliveryStage: isDomainUnverified ? 'RETRYABLE' : 'FAILED',
          latencyMs,
          sentToNetwork: true,
          failureKind: isDomainUnverified ? 'PRE_ACCEPTANCE_DOMAIN' : 'PERMANENT_4XX'
        };
      }

      const msgId =
        data?.emailId ||
        data?.data?.emailId ||
        data?.data?.message_id ||
        data?.data?.messageId ||
        data?.data?.id ||
        data?.message_id ||
        data?.messageId ||
        data?.id;
      return {
        success: true,
        status: res.status,
        provider: 'sender',
        messageId: msgId ? String(msgId) : undefined,
        deliveryStage: 'PROVIDER_ACCEPTED',
        latencyMs,
        sentToNetwork: true
      };
    }

    if (res.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(res, 60);
      console.warn('[SENDER_429]', { retryAfterSeconds });
      return {
        success: false,
        status: 429,
        provider: 'sender',
        error: 'Rate limit temporário excedido no Sender (HTTP 429)',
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
      console.error('[SENDER_AUTH_ERROR]', { status: 401 });
      return {
        success: false,
        status: 401,
        provider: 'sender',
        error: 'Credencial do Sender rejeitada (HTTP 401)',
        isPermanentFailure: false,
        retryAfterSeconds: 300,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_AUTH'
      };
    }

    const rawMsg = String(data?.message || data?.error || '').toLowerCase();
    const isQuota =
      res.status === 402 ||
      ((res.status === 403 || res.status === 422) && /(quota|credit|monthly limit|plan limit)/.test(rawMsg));

    if (isQuota) {
      console.warn('[SENDER_QUOTA_EXHAUSTED]', { status: res.status });
      return {
        success: false,
        status: res.status,
        provider: 'sender',
        error: `Cota mensal do Sender esgotada (HTTP ${res.status})`,
        isRateLimit: true,
        isQuotaExhausted: true,
        retryAfterSeconds: 3600,
        isPermanentFailure: false,
        deliveryStage: 'RETRYABLE',
        latencyMs,
        sentToNetwork: true,
        failureKind: 'PRE_ACCEPTANCE_QUOTA'
      };
    }

    const isDomainUnverified =
      (res.status === 400 || res.status === 403 || res.status === 422) &&
      /(domain|verify|verified|sender|dkim|spf|from)/.test(rawMsg);

    // Never echo raw provider message (may contain recipient PII)
    console.error('[SENDER_ERROR]', { status: res.status, isDomainUnverified });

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
      provider: 'sender',
      error: isDomainUnverified
        ? `Domínio remetente ainda não verificado no Sender (HTTP ${res.status})`
        : `Falha no envio pelo Sender (HTTP ${res.status})`,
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
    console.error('[SENDER_EXCEPTION]', aborted ? 'AbortError' : 'request_failed');
    return {
      success: false,
      status: 500,
      provider: 'sender',
      error: aborted ? 'Timeout na conexão com o Sender' : 'Falha de rede ao contatar o Sender',
      isPermanentFailure: false,
      deliveryStage: 'RETRYABLE',
      latencyMs,
      sentToNetwork: true,
      failureKind: 'AMBIGUOUS_NETWORK_OR_5XX'
    };
  }
}
