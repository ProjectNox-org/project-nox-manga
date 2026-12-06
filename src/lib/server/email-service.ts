import { getBrevoAccountQuota, sendBrevoEmail, type BrevoAccountQuotaSnapshot } from './brevo';
import { getEnvValue, type EmailProviderId, type ProviderSendResult } from './email-guard';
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
  return Number.isFinite(ms) && ms <= Date.now();
}

function isControlledFallbackEnabled(platformEnv?: any): boolean {
  const raw = String(getEnvValue(platformEnv, 'EMAIL_ALLOW_BREVO_SENDPULSE_FALLBACK') || '').toLowerCase();
  return raw === '1' || raw === 'true';
}

function isRetryableFallbackTrigger(result: ProviderSendResult): boolean {
  if (result.success) return false;
  if (result.deliveryStage === 'BLOCKED') return false;
  if (result.isDomainUnverified || result.isQuotaExhausted || result.isRateLimit) return true;
  if (result.status >= 500 || result.status === 401 || result.status === 403 || result.status === 402 || result.status === 429) {
    return true;
  }
  return false;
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

/**
 * Central deterministic email router & dispatcher.
 * - Preserves Rule I: Scans, Staff, Tickets, Moderation & Admin events go EXCLUSIVELY through Sender (never fallback).
 * - Preserves Rule II: HTML & text content pass unmodified to the chosen adapter.
 * - Never sends expired time-bound tokens (password recovery / email confirmation / email change).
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
      error: `Evento ${route.eventType} desabilitado para envio por e-mail pela política`,
      isPermanentFailure: true,
      blockedReason: 'policy_email_disabled',
      deliveryStage: 'BLOCKED'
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
      deliveryStage: 'EXPIRED'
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

  const primary = await dispatchToProvider(chosenProvider, params);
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

  // Controlled fallback ONLY between Brevo and SendPulse when explicitly enabled
  if (isControlledFallbackEnabled(params.platformEnv) && isRetryableFallbackTrigger(primaryNormalized)) {
    const fallbackProvider = route.fallbackProvider;
    const secondary = await dispatchToProvider(fallbackProvider, params);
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
