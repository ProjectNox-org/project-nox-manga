import { getBrevoAccountQuota, sendBrevoEmail, type BrevoAccountQuotaSnapshot } from './brevo';
import {
  getEnvValue,
  isAutomatedTestRuntime,
  isEmailSinkEnabled,
  type EmailFailureKind,
  type EmailProviderId,
  type ProviderSendResult
} from './email-guard';
import {
  assertProviderPolicyBoundary,
  isProviderAllowedForCategory,
  resolveEmailRoute,
  type EmailRouteDecision as EmailEventRoute
} from './email-router';
import {
  checkRecipientSuppression,
  releaseProviderQuota,
  tryReserveProviderQuota
} from './email-quota-control';
import { getMailjetAccountHealth, sendMailjetEmail, type MailjetAccountHealthSnapshot } from './providers/mailjet';
import { getResendAccountHealth, sendResendEmail, type ResendAccountHealthSnapshot } from './providers/resend';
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
  idempotencyKey?: string;
  outboxId?: string;
  platformEnv?: any;
}

export interface EmailProvidersHealthSummary {
  brevo: BrevoAccountQuotaSnapshot;
  sendpulse: SendPulseAccountQuotaCompat;
  mailjet: MailjetAccountHealthSnapshot;
  resend: ResendAccountHealthSnapshot;
}

type SendPulseAccountQuotaCompat = SendPulseAccountHealthSnapshot;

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

export function isControlledFallbackEnabled(platformEnv?: any): boolean {
  const multiRaw = String(getEnvValue(platformEnv, 'EMAIL_ALLOW_MULTI_PROVIDER_FALLBACK') || '').trim().toLowerCase();
  const legacyRaw = String(getEnvValue(platformEnv, 'EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK') || '').trim().toLowerCase();
  if (multiRaw === '0' || multiRaw === 'false' || legacyRaw === '0' || legacyRaw === 'false') {
    return false;
  }
  if (multiRaw === '1' || multiRaw === 'true' || legacyRaw === '1' || legacyRaw === 'true') {
    return true;
  }
  return !isAutomatedTestRuntime();
}

const PRE_ACCEPTANCE_FALLBACK_FAILURE_KINDS = new Set<EmailFailureKind>([
  'PRE_ACCEPTANCE_CONFIG',
  'PRE_ACCEPTANCE_QUOTA',
  'PRE_ACCEPTANCE_DOMAIN',
  'PRE_ACCEPTANCE_RATE_LIMIT',
  'PRE_ACCEPTANCE_AUTH',
  'PRE_ACCEPTANCE_SUPPRESSED'
]);

/**
 * Cross-provider fallback is ONLY safe when the primary provider deterministically
 * rejected before acceptance (missing config, 401/403 auth/domain, 402/429 quota/rate-limit).
 * Never fall back on network timeouts, socket errors or upstream 5xx (`AMBIGUOUS_NETWORK_OR_5XX`),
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

type AdapterCommon = {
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
};

const PROVIDER_ADAPTERS: Record<
  EmailProviderId,
  (common: AdapterCommon, platformEnv?: any) => Promise<ProviderSendResult>
> = {
  brevo: (common, platformEnv) => {
    const hasBrevoPlatformOverride = Boolean(
      platformEnv &&
        (platformEnv.BREVO_API_KEY ||
          platformEnv.BREVO_FROM_EMAIL ||
          platformEnv.BREVO_TRANSPORT ||
          platformEnv.BREVO_SINK_MODE ||
          platformEnv.BREVO_SINK_URL ||
          platformEnv.NOX_EMAIL_MODE ||
          platformEnv.EMAIL_TRANSPORT ||
          platformEnv.EMAIL_SINK_URL)
    );
    return hasBrevoPlatformOverride ? sendBrevoEmail(common, platformEnv) : sendBrevoEmail(common);
  },
  sendpulse: (common, platformEnv) => sendSendPulseEmail(common, platformEnv),
  mailjet: (common, platformEnv) => sendMailjetEmail(common, platformEnv),
  resend: (common, platformEnv) => sendResendEmail(common, platformEnv)
};

async function dispatchToProvider(
  provider: EmailProviderId,
  params: SendTransactionalEmailParams
): Promise<ProviderSendResult> {
  const common: AdapterCommon = {
    toEmail: params.toEmail,
    toName: params.toName,
    subject: params.subject,
    htmlContent: params.htmlContent,
    textContent: params.textContent,
    fromEmail: params.fromEmail,
    fromName: params.fromName,
    customHeaders: params.customHeaders,
    tags: params.tags,
    eventType: params.eventType,
    idempotencyKey: params.idempotencyKey || params.outboxId
  };

  return PROVIDER_ADAPTERS[provider](common, params.platformEnv);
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
 * Central deterministic email router & 4-provider dispatcher (Brevo, SendPulse, Mailjet, Resend).
 * - Enforces hard category boundaries (Mailjet never receives public unbounded events;
 *   Brevo public auth pool never receives Scan/Staff operational traffic).
 * - Preserves HTML & text content unmodified and strips List-Unsubscribe on security events.
 * - Never sends expired tokens and only falls back on deterministic pre-acceptance rejections.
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

  const chosenProvider: EmailProviderId =
    params.preferredProvider && isProviderAllowedForCategory(route.category, params.preferredProvider)
      ? params.preferredProvider
      : route.provider;

  assertProviderPolicyBoundary(route.eventType, chosenProvider, {
    scanId: params.scanId,
    entityType: params.entityType
  });

  const sanitizedParams: SendTransactionalEmailParams = {
    ...params,
    customHeaders: sanitizeOutboundHeaders(route.eventType, params.customHeaders)
  };
  const mandatoryEvent = isMandatorySecurityEvent(route.eventType);

  const attemptProviderWithGuards = async (
    provider: EmailProviderId,
    activeRoute: EmailEventRoute
  ): Promise<ProviderSendResult> => {
    const suppression = await checkRecipientSuppression({
      recipientEmail: sanitizedParams.toEmail,
      provider,
      isMandatory: mandatoryEvent,
      platformEnv: sanitizedParams.platformEnv
    });
    if (suppression.suppressed) {
      if (suppression.blocksMandatory || !suppression.fallbackEligible) {
        console.warn('[EMAIL_SUPPRESSION_BLOCKED]', {
          eventType: activeRoute.eventType,
          provider,
          reason: suppression.reason,
          mandatory: mandatoryEvent
        });
        return {
          success: false,
          status: 403,
          provider,
          error: 'Destinatário suprimido para este canal de envio',
          isPermanentFailure: true,
          blockedReason: suppression.reason || 'recipient_suppressed',
          deliveryStage: 'BLOCKED',
          sentToNetwork: false,
          failureKind: 'BLOCKED'
        };
      }
      console.warn('[EMAIL_SUPPRESSION_PROVIDER_SKIP]', {
        eventType: activeRoute.eventType,
        provider,
        reason: suppression.reason
      });
      return {
        success: false,
        status: 403,
        provider,
        error: `Provedor ${provider} suprimido por descadastro anterior; buscando alternativa segura`,
        isPermanentFailure: false,
        blockedReason: suppression.reason || 'provider_unsubscribed',
        deliveryStage: 'RETRYABLE',
        sentToNetwork: false,
        failureKind: 'PRE_ACCEPTANCE_SUPPRESSED'
      };
    }

    const skipQuota = isEmailSinkEnabled(sanitizedParams.platformEnv);
    const quota = skipQuota
      ? { allowed: true as const }
      : await tryReserveProviderQuota({
          provider,
          category: activeRoute.category,
          priority: activeRoute.priority,
          recipientEmail: sanitizedParams.toEmail,
          platformEnv: sanitizedParams.platformEnv
        });
    if (!quota.allowed) {
      const reason = quota.reason || `${provider}_quota_exceeded`;
      const isRate = reason.includes('second') || reason.includes('hour');
      console.warn('[EMAIL_QUOTA_PREVENTIVE_BLOCK]', {
        eventType: activeRoute.eventType,
        provider,
        reason,
        retryAfterSeconds: quota.retryAfterSeconds ?? null
      });
      return {
        success: false,
        status: 429,
        provider,
        error: `Cota preventiva atingida em ${provider} (${reason})`,
        isRateLimit: true,
        isQuotaExhausted: !isRate,
        retryAfterSeconds: quota.retryAfterSeconds ?? 60,
        deliveryStage: 'RETRYABLE',
        sentToNetwork: false,
        failureKind: isRate ? 'PRE_ACCEPTANCE_RATE_LIMIT' : 'PRE_ACCEPTANCE_QUOTA'
      };
    }

    const dispatched = (await dispatchToProvider(provider, sanitizedParams)) ?? {
      success: false,
      status: 500,
      provider,
      error: 'Resposta indefinida do provedor de e-mail'
    };

    if (!dispatched.success && dispatched.sentToNetwork === false) {
      await releaseProviderQuota(quota.reservation, sanitizedParams.platformEnv);
    }

    return dispatched;
  };

  const primary = await attemptProviderWithGuards(chosenProvider, route);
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

  if (!isControlledFallbackEnabled(params.platformEnv) || !isPreAcceptanceFallbackEligible(primaryNormalized)) {
    return primaryNormalized;
  }

  const tried = new Set<EmailProviderId>([chosenProvider]);
  let lastResult = primaryNormalized;

  for (const fallbackProvider of route.fallbackChain) {
    if (tried.has(fallbackProvider)) continue;
    if (!isProviderAllowedForCategory(route.category, fallbackProvider)) continue;
    if (!isPreAcceptanceFallbackEligible(lastResult)) break;

    tried.add(fallbackProvider);
    const prevProvider = lastResult.provider || chosenProvider;
    const secondary = await attemptProviderWithGuards(fallbackProvider, route);
    const secondaryNormalized: ProviderSendResult = {
      ...secondary,
      provider: secondary.provider || fallbackProvider,
      fallbackUsed: true
    };
    console.info('[EMAIL_DISPATCH_FALLBACK]', {
      eventType: route.eventType,
      fromProvider: prevProvider,
      toProvider: secondaryNormalized.provider,
      stage: secondaryNormalized.deliveryStage || (secondaryNormalized.success ? 'PROVIDER_ACCEPTED' : 'FAILED'),
      status: secondaryNormalized.status,
      latencyMs: secondaryNormalized.latencyMs ?? null,
      outboxId: params.outboxId || null
    });
    if (secondaryNormalized.success) {
      return secondaryNormalized;
    }
    lastResult = secondaryNormalized;
  }

  if (!primaryNormalized.isPermanentFailure || !lastResult.isPermanentFailure) {
    return {
      ...lastResult,
      isPermanentFailure: false,
      deliveryStage: lastResult.deliveryStage === 'BLOCKED' ? 'BLOCKED' : 'RETRYABLE'
    };
  }
  return lastResult;
}

export async function getAllEmailProvidersHealth(platformEnv?: any): Promise<EmailProvidersHealthSummary> {
  const [brevo, sendpulse, mailjet, resend] = await Promise.all([
    getBrevoAccountQuota({ platformEnv }).catch(() => ({
      ok: false,
      credits: null,
      planType: null,
      resetWindowUtc: '00:00 UTC (21:00 BRT)',
      checkedAt: new Date().toISOString()
    })),
    getSendPulseAccountHealth({ platformEnv }).catch(() => ({
      ok: false,
      configured: false,
      domainVerified: false,
      sendersCount: null,
      checkedAt: new Date().toISOString()
    })),
    getMailjetAccountHealth({ platformEnv }).catch(() => ({
      ok: false,
      configured: false,
      domainVerified: false,
      storedContactsCount: null,
      storedContactsLimit: 1000,
      contactQuotaStatus: 'unknown' as const,
      checkedAt: new Date().toISOString()
    })),
    getResendAccountHealth({ platformEnv }).catch(() => ({
      ok: false,
      configured: false,
      domainVerified: false,
      region: null,
      dailyQuotaUsed: null,
      monthlyQuotaUsed: null,
      rateLimitRemaining: null,
      checkedAt: new Date().toISOString()
    }))
  ]);

  return { brevo, sendpulse, mailjet, resend };
}
