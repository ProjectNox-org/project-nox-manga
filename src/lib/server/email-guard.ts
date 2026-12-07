import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type EmailProviderId = 'brevo' | 'sendpulse' | 'mailjet' | 'resend';

export type EmailDeliveryStage =
  | 'QUEUED'
  | 'PROCESSING'
  | 'PROVIDER_ACCEPTED'
  | 'DELIVERED'
  | 'BOUNCED'
  | 'BLOCKED'
  | 'DEFERRED'
  | 'RETRYABLE'
  | 'FAILED'
  | 'EXPIRED'
  | 'SINK_CAPTURED';

export type EmailFailureKind =
  | 'PRE_ACCEPTANCE_CONFIG'
  | 'PRE_ACCEPTANCE_QUOTA'
  | 'PRE_ACCEPTANCE_DOMAIN'
  | 'PRE_ACCEPTANCE_RATE_LIMIT'
  | 'PRE_ACCEPTANCE_AUTH'
  | 'PRE_ACCEPTANCE_SUPPRESSED'
  | 'AMBIGUOUS_NETWORK_OR_5XX'
  | 'PERMANENT_4XX'
  | 'EXPIRED'
  | 'BLOCKED';

/**
 * Reserved / unroutable TLDs and domains (RFC 2606 / RFC 6762) that must never
 * leave the application toward any real email provider API.
 */
const UNROUTABLE_TLDS = ['.invalid', '.local', '.localhost', '.test', '.internal', '.arpa', '.example'] as const;
const EXAMPLE_DOMAINS = new Set(['example.com', 'example.net', 'example.org']);

const SYNTHETIC_DISPOSABLE_QA_PATTERNS = [
  /^qa[_-][a-z0-9_.-]+@euploading\.com$/i,
  /^qa[_-][a-z0-9_.-]+@mail\.tm$/i
];

const SYNTHETIC_QA_SUBJECT_MARKERS = [
  'qa closure',
  'lab audit scans p0',
  'qa owner '
];

const EXPLICIT_TEST_TAGS = new Set(['test', 'qa', 'qa-test', 'e2e', 'synthetic']);

export interface CapturedSinkEmail {
  at: string;
  provider?: EmailProviderId;
  eventType?: string;
  toEmail: string;
  toName?: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
  fromEmail: string;
  fromName: string;
  tags?: string[];
  customHeaders?: Record<string, string>;
  messageId: string;
}

export interface ProviderSendResult {
  success: boolean;
  status: number;
  provider?: EmailProviderId;
  messageId?: string;
  error?: string;
  isRateLimit?: boolean;
  isQuotaExhausted?: boolean;
  isDomainUnverified?: boolean;
  retryAfterSeconds?: number;
  isPermanentFailure?: boolean;
  blockedReason?: string;
  deliveryStage?: EmailDeliveryStage;
  latencyMs?: number;
  fallbackUsed?: boolean;
  sentToNetwork?: boolean;
  failureKind?: EmailFailureKind;
}

/**
 * Parses `Retry-After` (delta seconds or HTTP-date) and `X-RateLimit-Reset`
 * into bounded positive seconds. Shared across all email provider adapters.
 */
export function parseRetryAfterSeconds(res: Response, fallbackSeconds = 60): number {
  const retryAfter = res.headers.get('retry-after')?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      const parsed = parseInt(retryAfter, 10);
      if (Number.isFinite(parsed) && parsed > 0) return Math.min(86400, parsed);
    } else {
      const dateMs = Date.parse(retryAfter);
      if (Number.isFinite(dateMs)) {
        const deltaSec = Math.ceil((dateMs - Date.now()) / 1000);
        if (deltaSec > 0) return Math.min(86400, deltaSec);
      }
    }
  }

  const reset = res.headers.get('x-ratelimit-reset')?.trim();
  if (reset) {
    const resetEpoch = parseInt(reset, 10);
    if (Number.isFinite(resetEpoch)) {
      const diff = Math.ceil(resetEpoch - Date.now() / 1000);
      if (diff > 0 && diff <= 3600) return diff;
    }
  }

  return fallbackSeconds;
}

const MAX_SINK_BUFFER = 250;
const capturedSinkEmails: CapturedSinkEmail[] = [];

export function getEnvValue(platformEnv: any, key: string): string | undefined {
  const fromPlatform = platformEnv && typeof platformEnv[key] === 'string' ? platformEnv[key] : undefined;
  if (fromPlatform !== undefined && fromPlatform !== '') return fromPlatform;
  const fromProc = typeof process !== 'undefined' && process.env ? process.env[key] : undefined;
  return fromProc !== undefined && fromProc !== '' ? fromProc : undefined;
}

export function extractDomain(email: string): string {
  const at = String(email || '').trim().lastIndexOf('@');
  if (at < 0) return '';
  return String(email || '').trim().slice(at + 1).toLowerCase();
}

export function isUnroutableTestDomain(email: string): boolean {
  const normalized = String(email || '').trim().toLowerCase();
  const domain = extractDomain(normalized);
  if (!domain) return false;
  if (UNROUTABLE_TLDS.some((tld) => domain === tld.slice(1) || domain.endsWith(tld))) {
    return true;
  }
  return SYNTHETIC_DISPOSABLE_QA_PATTERNS.some((re) => re.test(normalized));
}

export function isExampleReservedDomain(email: string): boolean {
  const domain = extractDomain(email);
  if (!domain) return false;
  if (EXAMPLE_DOMAINS.has(domain)) return true;
  return domain.endsWith('.example.com') || domain.endsWith('.example.net') || domain.endsWith('.example.org');
}

export function isTestOrSyntheticPayload({
  toEmail,
  subject,
  tags,
  customHeaders
}: {
  toEmail: string;
  subject?: string;
  tags?: string[];
  customHeaders?: Record<string, string>;
}): boolean {
  if (isUnroutableTestDomain(toEmail)) return true;

  if (customHeaders) {
    const testHeader = customHeaders['X-Nox-Test-Email'] || customHeaders['x-nox-test-email'];
    if (testHeader) return true;
  }

  if (Array.isArray(tags) && tags.some((t) => EXPLICIT_TEST_TAGS.has(String(t || '').trim().toLowerCase()))) {
    return true;
  }

  const subjLower = String(subject || '').toLowerCase();
  if (subjLower && SYNTHETIC_QA_SUBJECT_MARKERS.some((m) => subjLower.includes(m))) {
    return true;
  }

  return false;
}

export function isEmailSinkEnabled(platformEnv?: any): boolean {
  const emailTransport = (getEnvValue(platformEnv, 'EMAIL_TRANSPORT') || '').toLowerCase();
  const brevoTransport = (getEnvValue(platformEnv, 'BREVO_TRANSPORT') || '').toLowerCase();
  const mode = (getEnvValue(platformEnv, 'NOX_EMAIL_MODE') || '').toLowerCase();
  const emailSinkFlag = getEnvValue(platformEnv, 'EMAIL_SINK_MODE');
  const brevoSinkFlag = getEnvValue(platformEnv, 'BREVO_SINK_MODE');
  const sinkUrl = getEmailSinkUrl(platformEnv);
  return (
    emailTransport === 'sink' ||
    brevoTransport === 'sink' ||
    mode === 'sink' ||
    emailSinkFlag === '1' ||
    emailSinkFlag === 'true' ||
    brevoSinkFlag === '1' ||
    brevoSinkFlag === 'true' ||
    Boolean(sinkUrl)
  );
}

export function getEmailSinkUrl(platformEnv?: any): string | undefined {
  return getEnvValue(platformEnv, 'EMAIL_SINK_URL') || getEnvValue(platformEnv, 'BREVO_SINK_URL');
}

export function isAutomatedTestRuntime(): boolean {
  if (typeof process === 'undefined' || !process.env) return false;
  return Boolean(
    process.env.VITEST ||
    process.env.NODE_ENV === 'test' ||
    process.env.PLAYWRIGHT_TEST_BASE_URL ||
    process.env.PW_TEST ||
    process.env.CI
  );
}

export function isFetchMocked(): boolean {
  const fn = globalThis.fetch as any;
  return typeof fn === 'function' && (Boolean(fn.mock) || fn.name === 'mockConstructor');
}

export function recordCapturedSinkEmail(
  entry: Omit<CapturedSinkEmail, 'at' | 'messageId'>,
  platformEnv?: any
): CapturedSinkEmail {
  const full: CapturedSinkEmail = {
    ...entry,
    at: new Date().toISOString(),
    messageId: `local-sink-${entry.provider || 'email'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  };
  capturedSinkEmails.push(full);
  if (capturedSinkEmails.length > MAX_SINK_BUFFER) {
    capturedSinkEmails.shift();
  }
  const capturePath = getEnvValue(platformEnv, 'EMAIL_SINK_CAPTURE') || getEnvValue(platformEnv, 'BREVO_SINK_CAPTURE');
  if (capturePath) {
    try {
      mkdirSync(dirname(capturePath), { recursive: true });
      appendFileSync(capturePath, JSON.stringify(full) + '\n', 'utf8');
    } catch {
      // Best-effort file sink for external E2E processes
    }
  }
  return full;
}

export function getCapturedSinkEmails(): CapturedSinkEmail[] {
  return [...capturedSinkEmails];
}

export function clearCapturedSinkEmails(): void {
  capturedSinkEmails.length = 0;
}

/**
 * Enforces the Zero-QA-Leak boundary across ALL providers (Brevo, SendPulse, Mailjet, Resend).
 * Returns a blocking ProviderSendResult if the send must NOT hit a real provider network.
 */
export function evaluateOutboundEmailGuard({
  provider,
  toEmail,
  subject,
  tags,
  customHeaders
}: {
  provider: EmailProviderId;
  toEmail: string;
  subject?: string;
  tags?: string[];
  customHeaders?: Record<string, string>;
}): ProviderSendResult | null {
  const fetchMocked = isFetchMocked();

  if (isAutomatedTestRuntime() && !fetchMocked) {
    console.warn(`[${provider.toUpperCase()}_BLOCKED_TEST_RUNTIME]`);
    return {
      success: false,
      status: 403,
      provider,
      error: `Envio real para ${provider} bloqueado em ambiente de teste`,
      isPermanentFailure: true,
      blockedReason: provider === 'brevo' ? 'test_runtime_brevo_blocked' : `test_runtime_${provider}_blocked`,
      deliveryStage: 'BLOCKED',
      sentToNetwork: false,
      failureKind: 'BLOCKED'
    };
  }

  if (
    isTestOrSyntheticPayload({ toEmail, subject, tags, customHeaders }) ||
    (!fetchMocked && isExampleReservedDomain(toEmail))
  ) {
    console.warn(`[${provider.toUpperCase()}_BLOCKED_SYNTHETIC]`);
    return {
      success: false,
      status: 400,
      provider,
      error: `Destinatário ou payload sintético/de teste bloqueado antes da API ${provider}`,
      isPermanentFailure: true,
      blockedReason: 'synthetic_or_test_recipient_blocked',
      deliveryStage: 'BLOCKED',
      sentToNetwork: false,
      failureKind: 'BLOCKED'
    };
  }

  return null;
}

/**
 * Dispatches an email to the isolated mail sink when sink mode is enabled.
 */
export async function dispatchToIsolatedEmailSink({
  provider,
  eventType,
  toEmail,
  toName,
  subject,
  htmlContent,
  textContent,
  fromEmail,
  fromName,
  tags,
  customHeaders,
  platformEnv
}: {
  provider: EmailProviderId;
  eventType?: string;
  toEmail: string;
  toName?: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
  fromEmail: string;
  fromName: string;
  tags?: string[];
  customHeaders?: Record<string, string>;
  platformEnv?: any;
}): Promise<ProviderSendResult> {
  const sinkUrl = getEmailSinkUrl(platformEnv);
  if (sinkUrl) {
    try {
      const res = await fetch(sinkUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-nox-mail-sink': '1',
          'x-nox-email-provider': provider
        },
        body: JSON.stringify({
          provider,
          ...(eventType ? { eventType } : {}),
          sender: { name: fromName, email: fromEmail },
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
        provider,
        messageId: data?.messageId || `local-http-sink-${provider}-${Date.now()}`,
        deliveryStage: 'SINK_CAPTURED'
      };
    } catch {
      return {
        success: false,
        status: 500,
        provider,
        error: 'Falha ao enviar para o mail sink local',
        deliveryStage: 'FAILED'
      };
    }
  }

  const captured = recordCapturedSinkEmail(
    {
      provider,
      eventType,
      toEmail,
      toName,
      subject,
      htmlContent,
      textContent,
      fromEmail,
      fromName,
      tags,
      customHeaders
    },
    platformEnv
  );
  return {
    success: true,
    status: 201,
    provider,
    messageId: captured.messageId,
    deliveryStage: 'SINK_CAPTURED'
  };
}
