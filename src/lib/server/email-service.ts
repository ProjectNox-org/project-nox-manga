import { getBrevoAccountQuota, sendBrevoEmail, type BrevoAccountQuotaSnapshot } from './brevo';
import { getEnvValue, type EmailFailureKind, type EmailProviderId, type ProviderSendResult } from './email-guard';
import { assertSenderExclusivity, resolveEmailRoute } from './email-router';
import { getSenderAccountHealth, sendSenderEmail, type SenderAccountHealthSnapshot } from './providers/sender';
import {
  getSendPulseAccountHealth,
  sendSendPulseEmail,
  type SendPulseAccountHealthSnapshot
} from './providers/sendpulse';

export interface SendTransactionalEmailParams {
  eventType: string;
  toEmail: string;
  toName?: string;
  subject: string;
  htmlContent: string;
  textContent?: string;
  fromEmail?: string;
  fromName?: string;
  customHeaders?: Record<string, string>;
  tags?: string[];
  scanId?: string | null;
  entityType?: string | null;
  expiresAt?: string | Date | number | null;
  preferredProvider?: EmailProviderId | null;
  outboxId?: string;
  platformEnv?: any;
}

export interface EmailProvidersHealthSummary {
  brevo: BrevoAccountQuotaSnapshot;
  sender: SenderAccountHealthSnapshot;
  sendpulse: SendPulseAccountHealthSnapshot;
}

function isTokenExpired(expiresAt: string | Date | number | null | undefined): boolean {
  if (expiresAt === null || expiresAt === undefined) return false;
  const ms =
    typeof expiresAt === 'number'
      ? expiresAt < 1e12
        ? expiresAt * 1000
        : expiresAt
      : expiresAt instanceof Date
        ? expiresAt.getTime()
        : Date.parse(String(expiresAt));
  // Fail-closed: malformed expiration timestamp is never sent.
  if (!Number.isFinite(ms)) return true;
  return ms <= Date.now();
}

function isControlledFallbackEnabled(platformEnv?: any): boolean {
  const raw = String(getEnvValue(platformEnv, 'EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK') || '').toLowerCase();
  return raw === '1' || raw === 'true';
}

const PRE_ACCEPTANCE_FALLBACK_FAILURE_KINDS = new Set<EmailFailureKind>([
  'PRE_ACCEPTANCE_CONFIG',
  'PRE_ACCEPTANCE_QUOTA',
  'PRE_ACCEPTANCE_DOMAIN',
  'PRE_ACCEPTANCE_RATE_LIMIT',
  'PRE_ACCEPTANCE_AUTH'
]);

/**
 * Cross-provider fallback is ONLY safe when the primary provider deterministically
 * rejected before acceptance (missing config, 401 auth, 402 quota, 403/422 unverified domain, 429 rate-limit).
 * Never fall back on network timeouts, socket errors or upstream 5xx (`sentToNetwork: true` ambiguous state),
 * as the primary may already have queued delivery and falling back would duplicate the email.
 */
function isPreAcceptanceFallbackEligible(result: ProviderSendResult): boolean {
  if (result.success) return false;
  if (result.deliveryStage === 'BLOCKED' || result.deliveryStage === 'EXPIRED') return false;
  if (result.failureKind === 'AMBIGUOUS_NETWORK_OR_5XX' || result.failureKind === 'PERMANENT_4XX') return false;
  if (result.failureKind) {
    return PRE_ACCEPTANCE_FALLBACK_FAILURE_KINDS.has(result.failureKind);
  }
  return Boolean(result.sentToNetwork === false || result.isDomainUnverified || result.isQuotaExhausted || result.isRateLimit);
}

async function dispatchToProvider(
  provider: EmailProviderId,
  params: SendTransactionalEmailParams
): Promise<ProviderSendResult> {
  const common = {
    toEmail: params.toEmail,
    toName: params.toName,
    subject: params.subject,
    htmlContent: params.htmlContent,
    textContent: params.textContent,
    fromEmail: params.fromEmail,
    fromName: params.fromName,
    customHeaders: params.customHeaders,
    tags: params.tags,
    eventType: params.eventType
  };

  if (provider === 'sender') {
    return sendSenderEmail(common, params.platformEnv);
  }
  if (provider === 'sendpulse') {
    return sendSendPulseEmail(common, params.platformEnv);
  }
  const hasBrevoPlatformOverride = Boolean(
    params.platformEnv &&
      (params.platformEnv.BREVO_API_KEY ||
        params.platformEnv.BREVO_FROM_EMAIL ||
        params.platformEnv.BREVO_TRANSPORT ||
        params.platformEnv.BREVO_SINK_MODE ||
        params.platformEnv.BREVO_SINK_URL ||
        params.platformEnv.NOX_EMAIL_MODE ||
        params.platformEnv.EMAIL_TRANSPORT ||
        params.platformEnv.EMAIL_SINK_URL)
  );
  return hasBrevoPlatformOverride ? sendBrevoEmail(common, params.platformEnv) : sendBrevoEmail(common);
}

const MANDATORY_SECURITY_PREFIXES = ['AUTH_', 'SECURITY_'] as const;
const MANDATORY_SECURITY_TYPES = new Set(['ACCOUNT_STATUS_CHANGED', 'ACCOUNT_EMAIL_CHANGE_NOTICE']);

function isMandatorySecurityEvent(eventType: string): boolean {
  const normalized = String(eventType || '').trim().toUpperCase();
  return (
    MANDATORY_SECURITY_TYPES.has(normalized) ||
    MANDATORY_SECURITY_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

function sanitizeOutboundHeaders(
  eventType: string,
  headers?: Record<string, string>
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const mandatory = isMandatorySecurityEvent(eventType);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (mandatory && /^list-unsubscribe(-post)?$/i.test(k.trim())) {
      continue;
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Central deterministic email router & dispatcher.
 * - Preserves Rule I: Scans, Staff, Tickets, Moderation & Admin events go EXCLUSIVELY through Sender (never fallback).
 * - Preserves Rule II: HTML & text content pass unmodified to the chosen adapter.
 * - Never sends expired time-bound tokens (password recovery / email confirmation / email change).
 * - Never attaches List-Unsubscribe headers on mandatory security notifications.
 * - Never logs recipient email addresses, secrets, tokens or bodies.
 */
export async function sendTransactionalEmail(
  params: SendTransactionalEmailParams
): Promise<ProviderSendResult> {
  const route = resolveEmailRoute(params.eventType, {
    scanId: params.scanId,
    entityType: params.entityType
  });

  if (!route.sendEmail) {
    return {
      success: false,
      status: 403,
      provider: route.provider,
      error: `Evento ${route.eventType} desabilitado ou bloqueado para envio por e-mail pela política`,
      isPermanentFailure: true,
      blockedReason: route.category === 'DISABLED' ? 'policy_email_disabled' : 'unclassified_event_blocked',
      deliveryStage: 'BLOCKED',
      sentToNetwork: false,
      failureKind: 'BLOCKED'
    };
  }

  if (isTokenExpired(params.expiresAt)) {
    console.warn('[EMAIL_EXPIRED_SKIPPED]', { eventType: route.eventType, outboxId: params.outboxId || null });
    return {
      success: false,
      status: 410,
      provider: route.provider,
      error: 'Link ou token expirado antes do envio',
      isPermanentFailure: true,
      blockedReason: 'expired_token',
      deliveryStage: 'EXPIRED',
      sentToNetwork: false,
      failureKind: 'EXPIRED'
    };
  }

  const chosenProvider: EmailProviderId = route.immutableSender
    ? 'sender'
    : params.preferredProvider || route.provider;

  // Hard runtime invariant check (Rule I)
  assertSenderExclusivity(route.eventType, chosenProvider, {
    scanId: params.scanId,
    entityType: params.entityType
  });

  const sanitizedParams: SendTransactionalEmailParams = {
    ...params,
    customHeaders: sanitizeOutboundHeaders(route.eventType, params.customHeaders)
  };

  const primary = (await dispatchToProvider(chosenProvider, sanitizedParams)) ?? {
    success: false,
    status: 500,
    provider: chosenProvider,
    error: 'Resposta indefinida do provedor de e-mail'
  };
  const primaryNormalized: ProviderSendResult = {
    ...primary,
    provider: primary.provider || chosenProvider,
    fallbackUsed: false
  };

  console.info('[EMAIL_DISPATCH]', {
    eventType: route.eventType,
    provider: primaryNormalized.provider,
    stage: primaryNormalized.deliveryStage || (primaryNormalized.success ? 'PROVIDER_ACCEPTED' : 'FAILED'),
    status: primaryNormalized.status,
    latencyMs: primaryNormalized.latencyMs ?? null,
    outboxId: params.outboxId || null,
    fallback: false
  });

  if (primaryNormalized.success) {
    return primaryNormalized;
  }

  // Rule I: NEVER fall back out of Sender for Scans/Staff/Tickets/Moderation/Admin.
  if (route.immutableSender || !route.fallbackProvider) {
    return primaryNormalized;
  }

  // Controlled fallback ONLY between different providers (Brevo <-> SendPulse)
  // when explicitly enabled AND the failure is deterministically pre-acceptance.
  if (
    route.fallbackProvider !== chosenProvider &&
    isControlledFallbackEnabled(params.platformEnv) &&
    isPreAcceptanceFallbackEligible(primaryNormalized)
  ) {
    const fallbackProvider = route.fallbackProvider;
    const secondary = (await dispatchToProvider(fallbackProvider, sanitizedParams)) ?? {
      success: false,
      status: 500,
      provider: fallbackProvider,
      error: 'Resposta indefinida do provedor de fallback'
    };
    const secondaryNormalized: ProviderSendResult = {
      ...secondary,
      provider: secondary.provider || fallbackProvider,
      fallbackUsed: true
    };
    console.info('[EMAIL_DISPATCH_FALLBACK]', {
      eventType: route.eventType,
      fromProvider: chosenProvider,
      toProvider: secondaryNormalized.provider,
      stage: secondaryNormalized.deliveryStage || (secondaryNormalized.success ? 'PROVIDER_ACCEPTED' : 'FAILED'),
      status: secondaryNormalized.status,
      latencyMs: secondaryNormalized.latencyMs ?? null,
      outboxId: params.outboxId || null
    });
    if (secondaryNormalized.success) {
      return secondaryNormalized;
    }
    // Preserve original retryability if both failed transiently
    if (!primaryNormalized.isPermanentFailure || !secondaryNormalized.isPermanentFailure) {
      return {
        ...secondaryNormalized,
        isPermanentFailure: false,
        deliveryStage: 'RETRYABLE'
      };
    }
    return secondaryNormalized;
  }

  return primaryNormalized;
}

export async function getAllEmailProvidersHealth(platformEnv?: any): Promise<EmailProvidersHealthSummary> {
  const [brevo, sender, sendpulse] = await Promise.all([
    getBrevoAccountQuota({ platformEnv }).catch(() => ({
      ok: false,
      credits: null,
      planType: null,
      resetWindowUtc: '00:00 UTC (21:00 BRT)',
      checkedAt: new Date().toISOString()
    })),
    getSenderAccountHealth({ platformEnv }).catch(() => ({
      ok: false,
      configured: false,
      domainVerified: false,
      domainsCount: null,
      rateLimitRemaining: null,
      checkedAt: new Date().toISOString()
    })),
    getSendPulseAccountHealth({ platformEnv }).catch(() => ({
      ok: false,
      configured: false,
      domainVerified: false,
      sendersCount: null,
      checkedAt: new Date().toISOString()
    }))
  ]);

  return { brevo, sender, sendpulse };
}
