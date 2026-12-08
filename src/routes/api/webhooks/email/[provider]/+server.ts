import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { getEnvValue, type EmailProviderId } from '$lib/server/email-guard';
import { recordRecipientSuppression } from '$lib/server/email-quota-control';
import { executePostgresSql } from '$lib/server/postgres';

const VALID_PROVIDERS = new Set<EmailProviderId>(['brevo', 'sendpulse', 'mailjet', 'resend']);
const SVIX_TIMESTAMP_TOLERANCE_SEC = 300;

function safeSecretEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.byteLength !== bb.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < ab.byteLength; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function decodeBase64Bytes(b64: string): Uint8Array | null {
  try {
    if (typeof Buffer !== 'undefined') {
      return Uint8Array.from(Buffer.from(b64, 'base64'));
    }
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function encodeBase64Bytes(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(u8).toString('base64');
  }
  let bin = '';
  for (const b of u8) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function computeHmacSha256Hex(rawBody: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function verifySvixSignature(
  request: Request,
  rawBody: string,
  secrets: string[],
  nowEpochSec = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const svixId = request.headers.get('svix-id')?.trim() || '';
  const svixTimestamp = request.headers.get('svix-timestamp')?.trim() || '';
  const svixSignature = request.headers.get('svix-signature')?.trim() || '';
  if (!svixId || !svixTimestamp || !svixSignature || !/^\d+$/.test(svixTimestamp)) {
    return false;
  }

  const ts = parseInt(svixTimestamp, 10);
  if (Math.abs(nowEpochSec - ts) > SVIX_TIMESTAMP_TOLERANCE_SEC) {
    return false;
  }

  const signedContent = `${svixId}.${svixTimestamp}.${rawBody}`;
  const sigCandidates = svixSignature
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => (part.startsWith('v1,') ? part.slice(3) : ''))
    .filter(Boolean);

  if (sigCandidates.length === 0) return false;

  const enc = new TextEncoder();
  for (const rawSecret of secrets) {
    const keyBytes = rawSecret.startsWith('whsec_')
      ? decodeBase64Bytes(rawSecret.slice(6))
      : enc.encode(rawSecret);
    if (!keyBytes || keyBytes.byteLength === 0) continue;

    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(keyBytes),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const mac = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(signedContent));
    const expectedB64 = encodeBase64Bytes(mac);
    if (sigCandidates.some((cand) => safeSecretEqual(cand, expectedB64))) {
      return true;
    }
  }
  return false;
}

async function verifyWebhookAuthentication(
  provider: EmailProviderId,
  request: Request,
  rawBody: string,
  platformEnv?: any
): Promise<boolean> {
  const providerKeyName = `${provider.toUpperCase()}_WEBHOOK_SECRET`;
  const providerSecret = getEnvValue(platformEnv, providerKeyName) || (env as any)[providerKeyName];
  const sharedSecret = getEnvValue(platformEnv, 'EMAIL_WEBHOOK_SECRET') || env.EMAIL_WEBHOOK_SECRET;
  const secrets = Array.from(new Set([providerSecret, sharedSecret].filter((s): s is string => Boolean(s && s.trim()))));

  if (secrets.length === 0) {
    return false;
  }

  const headerSecret = request.headers.get('x-nox-webhook-secret')?.trim() || '';
  const authHeader = request.headers.get('authorization')?.trim() || '';
  const bearerSecret = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const directSecret = headerSecret || bearerSecret;

  if (directSecret && secrets.some((s) => safeSecretEqual(directSecret, s))) {
    return true;
  }

  if (provider === 'mailjet' && authHeader.startsWith('Basic ')) {
    const decodedBytes = decodeBase64Bytes(authHeader.slice(6).trim());
    const decoded = decodedBytes ? new TextDecoder().decode(decodedBytes) : '';
    const colon = decoded.indexOf(':');
    const basicPass = colon >= 0 ? decoded.slice(colon + 1) : decoded;
    if (basicPass && secrets.some((s) => safeSecretEqual(basicPass, s) || safeSecretEqual(decoded, s))) {
      return true;
    }
  }

  if (provider === 'resend' && (await verifySvixSignature(request, rawBody, secrets))) {
    return true;
  }

  const sigHeader =
    request.headers.get('x-signature') ||
    request.headers.get('x-sendpulse-signature') ||
    request.headers.get('x-webhook-signature') ||
    request.headers.get('signature') ||
    '';
  const normalizedSig = sigHeader.trim().replace(/^sha256=/i, '').toLowerCase();

  if (normalizedSig && /^[0-9a-f]{64}$/.test(normalizedSig)) {
    for (const secret of secrets) {
      const expectedHex = await computeHmacSha256Hex(rawBody, secret);
      if (safeSecretEqual(normalizedSig, expectedHex)) {
        return true;
      }
    }
  }

  return false;
}

type MappedDeliveryStatus = 'DELIVERED' | 'BOUNCED' | 'BLOCKED' | 'DEFERRED';

function deliveryStatusRank(status: MappedDeliveryStatus): number {
  switch (status) {
    case 'DEFERRED':
      return 1;
    case 'DELIVERED':
      return 2;
    case 'BOUNCED':
    case 'BLOCKED':
      return 3;
  }
}

function mapProviderEventToDeliveryStatus(rawEvent: string): {
  deliveryStatus: MappedDeliveryStatus | null;
  rank: number;
  isDelivered: boolean;
} {
  const ev = String(rawEvent || '').trim().toLowerCase();
  if (!ev) return { deliveryStatus: null, rank: 0, isDelivered: false };
  if (
    [
      'delivered',
      'delivery',
      'deliver',
      'sent',
      'sent_delivered',
      'email.delivered',
      'message.delivered'
    ].includes(ev)
  ) {
    return { deliveryStatus: 'DELIVERED', rank: 2, isDelivered: true };
  }
  if (
    [
      'hard_bounce',
      'soft_bounce',
      'bounce',
      'bounced',
      'bounces/new',
      'not_delivered',
      'email.bounced',
      'message.bounced'
    ].includes(ev)
  ) {
    return { deliveryStatus: 'BOUNCED', rank: 3, isDelivered: false };
  }
  if (
    [
      'blocked',
      'spam',
      'spam_complaint',
      'complaint',
      'unsub',
      'unsubscribed',
      'unsubscribe',
      'rejected',
      'reject',
      'invalid',
      'invalid_email',
      'error',
      'email.complained',
      'email.rejected'
    ].includes(ev)
  ) {
    return { deliveryStatus: 'BLOCKED', rank: 3, isDelivered: false };
  }
  if (['deferred', 'delayed', 'queued', 'request', 'email.deferred', 'email.delivery_delayed'].includes(ev)) {
    return { deliveryStatus: 'DEFERRED', rank: 1, isDelivered: false };
  }
  return { deliveryStatus: null, rank: 0, isDelivered: false };
}

function extractMessageIdForProvider(provider: EmailProviderId, item: any): string {
  let rawId: unknown;
  if (provider === 'brevo') {
    // On Brevo webhooks `item.id` is the webhook record ID, never the SMTP message ID.
    rawId = item['message-id'] ?? item.messageId ?? item.message_id ?? item?.data?.message_id;
  } else if (provider === 'mailjet') {
    rawId = item.MessageID ?? item.message_id ?? item['message-id'] ?? item.Message_GUID ?? item.messageId;
  } else if (provider === 'resend') {
    rawId = item?.data?.email_id ?? item.email_id ?? item.emailId ?? item.messageId ?? item.message_id ?? item.id;
  } else {
    rawId =
      item.message_id ??
      item['message-id'] ??
      item.messageId ??
      item?.data?.email_id ??
      item?.data?.message_id ??
      item.email_id ??
      item?.data?.id ??
      item.id ??
      item.task_id;
  }
  if (typeof rawId === 'string' || typeof rawId === 'number') {
    return String(rawId).trim().slice(0, 200);
  }
  return '';
}

function extractRecipientEmailFromItem(item: any): string | undefined {
  const candidates = [
    item?.email,
    item?.recipient,
    item?.Recipient,
    item?.to_email,
    item?.data?.email,
    Array.isArray(item?.data?.to) ? item.data.to[0] : item?.data?.to,
    Array.isArray(item?.to) ? item.to[0] : item?.to
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim())) {
      return raw.trim().toLowerCase();
    }
  }
  return undefined;
}

function classifySuppressionFromEvent(
  rawEvent: string
): { reason: 'HARD_BOUNCE' | 'SPAM_COMPLAINT' | 'PROVIDER_UNSUBSCRIBED'; blocksMandatory: boolean } | null {
  const ev = String(rawEvent || '').trim().toLowerCase();
  if (!ev) return null;
  if (['hard_bounce', 'email.bounced', 'message.bounced', 'bounces/new', 'bounce'].includes(ev)) {
    return { reason: 'HARD_BOUNCE', blocksMandatory: true };
  }
  if (['spam', 'spam_complaint', 'complaint', 'email.complained'].includes(ev)) {
    return { reason: 'SPAM_COMPLAINT', blocksMandatory: true };
  }
  if (['unsub', 'unsubscribed', 'unsubscribe'].includes(ev)) {
    return { reason: 'PROVIDER_UNSUBSCRIBED', blocksMandatory: false };
  }
  return null;
}

function extractWebhookEvents(
  provider: EmailProviderId,
  payload: any
): Array<{ messageId: string; event: string; recipientEmail?: string }> {
  const items = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.events)
      ? payload.events
      : [payload];
  const out: Array<{ messageId: string; event: string; recipientEmail?: string }> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const messageId = extractMessageIdForProvider(provider, item);
    const rawEvent = item.event || item.event_type || item.type || item.status || item?.data?.event;
    if (messageId && typeof rawEvent === 'string' && rawEvent.trim()) {
      out.push({
        messageId,
        event: rawEvent.trim().slice(0, 64),
        recipientEmail: extractRecipientEmailFromItem(item)
      });
    }
  }
  return out;
}

const RANK_EXPR = `CASE delivery_status
  WHEN 'BOUNCED' THEN 3
  WHEN 'BLOCKED' THEN 3
  WHEN 'DELIVERED' THEN 2
  WHEN 'DEFERRED' THEN 1
  WHEN 'ACCEPTED' THEN 1
  WHEN 'ACCEPTED_NO_ID' THEN 1
  WHEN 'PROVIDER_ACCEPTED' THEN 1
  WHEN 'SENDING' THEN 1
  WHEN 'QUEUED' THEN 1
  ELSE 0
END`;

export const POST: RequestHandler = async ({ params, request, platform }) => {
  const platformEnv = (platform as any)?.env;
  const provider = String(params.provider || '').toLowerCase() as EmailProviderId;
  if (!VALID_PROVIDERS.has(provider)) {
    error(404, 'Unknown email provider');
  }

  const rawBody = await request.text().catch(() => '');
  const authorized = await verifyWebhookAuthentication(provider, request, rawBody, platformEnv);
  if (!authorized) {
    error(401, 'Unauthorized webhook');
  }

  let payload: any;
  try {
    payload = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    payload = null;
  }
  if (!payload || typeof payload !== 'object') {
    error(400, 'Invalid JSON webhook payload');
  }

  const events = extractWebhookEvents(provider, payload);
  let updated = 0;

  for (const ev of events) {
    const sup = classifySuppressionFromEvent(ev.event);
    if (sup && ev.recipientEmail) {
      await recordRecipientSuppression({
        recipientEmail: ev.recipientEmail,
        provider,
        reason: sup.reason,
        blocksMandatory: sup.blocksMandatory,
        lastEvent: ev.event,
        platformEnv
      }).catch(() => {});
    }

    const mapped = mapProviderEventToDeliveryStatus(ev.event);
    if (!mapped.deliveryStatus) continue;
    const rank = mapped.rank || deliveryStatusRank(mapped.deliveryStatus);

    try {
      const scanRes = await executePostgresSql(
        `UPDATE public.scan_email_outbox_ysql
            SET delivery_status = $2,
                provider_event = $3,
                delivered_at = CASE WHEN $4::boolean THEN COALESCE(delivered_at, now()) ELSE delivered_at END,
                status = CASE WHEN status = 'DELIVERY_UNCERTAIN' AND $4::boolean THEN 'SENT' ELSE status END,
                sent_at = CASE WHEN status = 'DELIVERY_UNCERTAIN' AND $4::boolean THEN COALESCE(sent_at, delivered_at, now()) ELSE sent_at END
          WHERE provider_message_id = $1
            AND (provider IS NULL OR provider = $5)
            AND ($6::int > (${RANK_EXPR}) OR ($6::int = (${RANK_EXPR}) AND provider_event IS DISTINCT FROM $3 AND delivery_status IS DISTINCT FROM 'DELIVERED'))`,
        [ev.messageId, mapped.deliveryStatus, ev.event, mapped.isDelivered, provider, rank],
        platformEnv
      );
      updated += scanRes.rowCount ?? 0;
    } catch (err: any) {
      if (err?.code !== '42703') {
        console.warn('[EMAIL_WEBHOOK_SCAN_UPDATE_WARN]', { provider, code: err?.code || 'err' });
      }
    }

    try {
      const accRes = await executePostgresSql(
        `UPDATE public.account_email_outbox
            SET delivery_status = $2,
                provider_event = $3,
                delivered_at = CASE WHEN $4::boolean THEN COALESCE(delivered_at, now()) ELSE delivered_at END
          WHERE provider_message_id = $1
            AND (provider IS NULL OR provider = $5)
            AND ($6::int > (${RANK_EXPR}) OR ($6::int = (${RANK_EXPR}) AND provider_event IS DISTINCT FROM $3 AND delivery_status IS DISTINCT FROM 'DELIVERED'))`,
        [ev.messageId, mapped.deliveryStatus, ev.event, mapped.isDelivered, provider, rank],
        platformEnv
      );
      updated += accRes.rowCount ?? 0;
    } catch (err: any) {
      if (err?.code === '42703') {
        await executePostgresSql(
          `UPDATE public.account_email_outbox
              SET provider_event = $2,
                  delivered_at = CASE WHEN $3::boolean THEN COALESCE(delivered_at, now()) ELSE delivered_at END
            WHERE provider_message_id = $1
              AND (provider IS NULL OR provider = $4)`,
          [ev.messageId, ev.event, mapped.isDelivered, provider],
          platformEnv
        ).catch(() => {});
      } else {
        console.warn('[EMAIL_WEBHOOK_ACCOUNT_UPDATE_WARN]', { provider, code: err?.code || 'err' });
      }
    }
  }

  return json({ ok: true, provider, received: events.length, updated });
};
