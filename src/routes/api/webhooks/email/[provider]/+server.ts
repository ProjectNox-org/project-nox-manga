import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { getEnvValue, type EmailProviderId } from '$lib/server/email-guard';
import { executeYugabyteSql } from '$lib/server/yugabyte';

const VALID_PROVIDERS = new Set<EmailProviderId>(['brevo', 'sender', 'sendpulse']);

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

function mapProviderEventToDeliveryStatus(rawEvent: string): {
  deliveryStatus: 'DELIVERED' | 'BOUNCED' | 'BLOCKED' | 'DEFERRED' | null;
  isDelivered: boolean;
} {
  const ev = String(rawEvent || '').trim().toLowerCase();
  if (!ev) return { deliveryStatus: null, isDelivered: false };
  if (['delivered', 'delivery', 'sent_delivered', 'email.delivered', 'message.delivered'].includes(ev)) {
    return { deliveryStatus: 'DELIVERED', isDelivered: true };
  }
  if (['hard_bounce', 'soft_bounce', 'bounce', 'bounced', 'email.bounced', 'message.bounced'].includes(ev)) {
    return { deliveryStatus: 'BOUNCED', isDelivered: false };
  }
  if (['blocked', 'spam', 'complaint', 'unsubscribed', 'rejected', 'invalid'].includes(ev)) {
    return { deliveryStatus: 'BLOCKED', isDelivered: false };
  }
  if (['deferred', 'delayed', 'queued'].includes(ev)) {
    return { deliveryStatus: 'DEFERRED', isDelivered: false };
  }
  return { deliveryStatus: null, isDelivered: false };
}

function extractWebhookEvents(payload: any): Array<{ messageId: string; event: string }> {
  const items = Array.isArray(payload) ? payload : Array.isArray(payload?.events) ? payload.events : [payload];
  const out: Array<{ messageId: string; event: string }> = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rawId =
      item['message-id'] ||
      item.messageId ||
      item.message_id ||
      item?.data?.message_id ||
      item?.data?.id ||
      item?.id;
    const rawEvent = item.event || item.type || item.status;
    if (typeof rawId === 'string' && rawId.trim() && typeof rawEvent === 'string' && rawEvent.trim()) {
      out.push({ messageId: rawId.trim().slice(0, 200), event: rawEvent.trim().slice(0, 64) });
    }
  }
  return out;
}

export const POST: RequestHandler = async ({ params, request, platform }) => {
  const platformEnv = (platform as any)?.env;
  const provider = String(params.provider || '').toLowerCase() as EmailProviderId;
  if (!VALID_PROVIDERS.has(provider)) {
    error(404, 'Unknown email provider');
  }

  const expectedSecret = getEnvValue(platformEnv, 'EMAIL_WEBHOOK_SECRET') || env.EMAIL_WEBHOOK_SECRET;
  if (!expectedSecret) {
    // Fail-closed: unconfigured webhook endpoint never accepts unauthenticated updates
    error(401, 'Webhook secret not configured');
  }

  const headerSecret = request.headers.get('x-nox-webhook-secret') || '';
  const authHeader = request.headers.get('authorization') || '';
  const bearerSecret = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const provided = headerSecret || bearerSecret;

  if (!safeSecretEqual(provided, expectedSecret)) {
    error(401, 'Unauthorized webhook');
  }

  const payload = await request.json().catch(() => null);
  if (!payload || typeof payload !== 'object') {
    error(400, 'Invalid JSON webhook payload');
  }

  const events = extractWebhookEvents(payload);
  let updated = 0;

  for (const ev of events) {
    const mapped = mapProviderEventToDeliveryStatus(ev.event);
    if (!mapped.deliveryStatus) continue;

    try {
      const scanRes = await executeYugabyteSql(
        `UPDATE public.scan_email_outbox_ysql
            SET delivery_status = $2,
                provider_event = $3,
                delivered_at = CASE WHEN $4::boolean THEN COALESCE(delivered_at, now()) ELSE delivered_at END
          WHERE provider_message_id = $1
            AND (provider IS NULL OR provider = $5)`,
        [ev.messageId, mapped.deliveryStatus, ev.event, mapped.isDelivered, provider],
        platformEnv
      );
      updated += scanRes.rowCount ?? 0;
    } catch (err: any) {
      if (err?.code !== '42703') {
        console.warn('[EMAIL_WEBHOOK_SCAN_UPDATE_WARN]', { provider, code: err?.code || 'err' });
      }
    }

    try {
      const accRes = await executeYugabyteSql(
        `UPDATE public.account_email_outbox
            SET provider_event = $2,
                delivered_at = CASE WHEN $3::boolean THEN COALESCE(delivered_at, now()) ELSE delivered_at END
          WHERE provider_message_id = $1
            AND (provider IS NULL OR provider = $4)`,
        [ev.messageId, ev.event, mapped.isDelivered, provider],
        platformEnv
      );
      updated += accRes.rowCount ?? 0;
    } catch (err: any) {
      if (err?.code !== '42703') {
        console.warn('[EMAIL_WEBHOOK_ACCOUNT_UPDATE_WARN]', { provider, code: err?.code || 'err' });
      }
    }
  }

  return json({ ok: true, provider, received: events.length, updated });
};
