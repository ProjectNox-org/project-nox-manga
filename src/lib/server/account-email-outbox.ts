// Durable outbox for the "your e-mail address was changed" notice.
//
// Wired: applyEmailChange() inserts the row inside the same transaction as the
// auth.users update and the session revocation, and the internal email-processor
// endpoint drains it (runAccountOutboxIsolated) alongside the scan queue. The
// direct best-effort notice was removed from confirm-email, so there is exactly
// one delivery path.
//
// Guarantee: durable row + bounded attempts. Not eventual delivery, not
// exactly-once. A worker that loses its lease after Brevo accepted the message
// can resend it; fencing keeps the stored state consistent, it cannot undo the
// provider-side send. Brevo's /v3/smtp/email has no verified idempotency key, so
// the custom header below is metadata only and delivery is at-least-once.

import { type sendBrevoEmail } from './brevo';
import { computeOutboxRetryDisposition } from './email-outbox-reliability';
import { sendTransactionalEmail } from './email-service';
import { withPostgresTransaction } from './postgres';
import { formatRecipientGreetingName } from './recipient-identity';

export const ACCOUNT_EMAIL_NOTICE_SUBJECT = 'Aviso de segurança: e-mail da sua conta foi alterado';
export const ACCOUNT_EMAIL_MAX_ATTEMPTS = 5;
export const ACCOUNT_EMAIL_RETRY_SECONDS = [60, 300, 900, 3600] as const;
export const ACCOUNT_EMAIL_PURGE_LIMIT = 200;
export const ACCOUNT_EMAIL_RETENTION_DAYS = 7;

// Mirrors the CHECK constraints in both migrations (length() = characters, not
// bytes, because that is what PostgreSQL measures).
const MAX_HTML_CHARS = 2048;
const MAX_TEXT_CHARS = 2048;
const MAX_ERROR_CHARS = 300;

type SqlClient = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };

export function escapeHtmlText(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] as string));
}

// `a***@dominio` - the local part is never recoverable past its first character.
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email[0]}***@${email.slice(at + 1)}`;
}

// Only the masked NEW address is rendered; the raw address never enters the row.
// Must remain <= MAX_HTML_CHARS (2048) to satisfy the database CHECK constraint.
export function buildAccountEmailNoticeHtml(maskedNewEmail: string, recipientName?: string): string {
  const masked = escapeHtmlText(String(maskedNewEmail || '').slice(0, 110));
  const cleanName = formatRecipientGreetingName({ fallbackName: recipientName });
  const greetHtml = cleanName
    ? `Olá, <strong style="color:#fff;">${escapeHtmlText(cleanName)}</strong>,`
    : 'Olá,';
  const html =
    `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
    `<body style="margin:0;padding:16px;background:#07080d;font-family:system-ui,sans-serif;color:#f8fafc;">` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#111422;border:1px solid #262b42;border-radius:14px;">` +
    `<tr><td align="center" style="padding:20px;background:#121526;border-bottom:1px solid #23283d;text-align:center;">` +
    `<img src="https://projectnox.org/brand/nox-logo-email.png" alt="Project Nox" width="56" height="56" style="display:block;margin:0 auto 8px;border-radius:12px;">` +
    `<div style="font-size:11px;font-weight:800;letter-spacing:.26em;color:#dfc28d;">PROJECT</div>` +
    `<div style="font-size:20px;font-weight:900;letter-spacing:.2em;color:#b59af5;margin-top:2px;">NOX</div>` +
    `<div style="margin-top:10px;"><span style="display:inline-block;padding:4px 12px;border-radius:99px;background:#2b1620;border:1px solid #ef4444;color:#fca5a5;font-size:10px;font-weight:800;">ALERTA DE SEGURANÇA</span></div>` +
    `</td></tr>` +
    `<tr><td align="center" style="padding:22px;color:#e2e8f0;font-size:14px;line-height:1.5;text-align:center;">` +
    `<p style="margin:0 0 10px;color:#cbd5e1;">${greetHtml}</p>` +
    `<p style="margin:0 0 12px;">O e-mail da conta Project Nox mudou para <strong style="color:#fff;overflow-wrap:anywhere;">${masked}</strong>.</p>` +
    `<p style="margin:0 0 16px;color:#cbd5e1;">Se não foi você, redefina a senha agora: todas as sessões foram encerradas.</p>` +
    `<a href="https://projectnox.org/recuperar" style="display:inline-block;padding:11px 22px;border-radius:9px;background:#7c3aed;color:#fff;font-weight:700;text-decoration:none;font-size:13px;">Redefinir senha →</a>` +
    `</td></tr>` +
    `<tr><td align="center" style="padding:14px;background:#0b0d17;border-top:1px solid #23283d;text-align:center;font-size:11px;color:#94a3b8;">Aviso obrigatório de segurança &bull; projectnox.org</td></tr>` +
    `</table></body></html>`;
  if (html.length <= MAX_HTML_CHARS) return html;
  // Fallback for pathological strings whose HTML-entity expansion exceeds 2048 chars.
  return `<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,sans-serif;line-height:1.5;text-align:center;"><p>${greetHtml}</p><p>O endereço de e-mail da sua conta Project Nox foi alterado para <strong>${masked.slice(0, 64)}</strong>.</p><p>Se não foi você, redefina a senha imediatamente: todas as sessões existentes foram encerradas.</p></body></html>`.slice(0, MAX_HTML_CHARS);
}

// Plain-text alternative of the same notice, sent as Brevo textContent. It
// carries the same masked address as the HTML part; line breaks inside the
// masked value are collapsed so a hostile newline cannot forge notice lines.
export function buildAccountEmailNoticeText(maskedNewEmail: string, recipientName?: string): string {
  const masked = String(maskedNewEmail).replace(/[\r\n]+/g, ' ');
  const cleanName = formatRecipientGreetingName({ fallbackName: recipientName });
  const prefix = cleanName ? `Olá, ${cleanName}, o` : 'O';
  const text =
    `${prefix} endereço de e-mail da sua conta Project Nox foi alterado para ${masked}.\n\n` +
    `Se não foi você, redefina a senha imediatamente: todas as sessões existentes foram encerradas.`;
  return text.length <= MAX_TEXT_CHARS ? text : text.slice(0, MAX_TEXT_CHARS);
}

export function accountEmailIdempotencyKey(userId: string, fingerprint: string): string {
  return `${userId}:${fingerprint}`;
}

export function nextRetrySeconds(attempts: number): number {
  return ACCOUNT_EMAIL_RETRY_SECONDS[Math.min(Math.max(attempts, 1), ACCOUNT_EMAIL_RETRY_SECONDS.length) - 1];
}

// Must run on the SAME transaction client as the auth.users update and the
// session revocation: a failed INSERT has to roll back the whole change.
// ON CONFLICT makes a token replay a no-op instead of a duplicate notice.
export async function enqueueAccountEmailNotice(
  client: SqlClient,
  {
    userId,
    oldEmail,
    newEmail,
    fingerprint,
    recipientName
  }: { userId: string; oldEmail: string; newEmail: string; fingerprint: string; recipientName?: string }
): Promise<boolean> {
  const maskedNewEmail = maskEmail(newEmail);
  const res = await client.query(
    `INSERT INTO public.account_email_outbox (user_id, recipient_email, subject, html_body, text_body, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [
      userId,
      oldEmail,
      ACCOUNT_EMAIL_NOTICE_SUBJECT,
      buildAccountEmailNoticeHtml(maskedNewEmail, recipientName),
      buildAccountEmailNoticeText(maskedNewEmail, recipientName),
      accountEmailIdempotencyKey(userId, fingerprint)
    ]
  );
  return (res.rowCount ?? 0) === 1;
}

export interface ClaimedAccountEmail {
  id: string;
  recipient_email: string;
  subject: string;
  html_body: string;
  // Null on rows queued before the text_body migration; those send HTML-only.
  text_body: string | null;
  attempts: number;
  lease_version: number | string;
}

export async function claimAccountEmailOutbox(env: any, limit: number, workerId: string, leaseSeconds = 120): Promise<ClaimedAccountEmail[]> {
  return withPostgresTransaction(env, async (client) => {
    const res = await client.query(`SELECT * FROM public.claim_account_email_outbox($1, $2, $3)`, [limit, workerId, leaseSeconds]);
    return res.rows as ClaimedAccountEmail[];
  });
}

// Fenced completion: `lease_version = $2 AND status = 'PROCESSING'` is the whole
// guarantee. rowCount 0 means a newer worker owns the row, so this late result
// is discarded and cannot overwrite it.
//
// scheduled_at is set to `now() + COALESCE($5, 60) seconds` when the row goes
// back to PENDING. The COALESCE is load-bearing: `NULL || ' seconds'` is NULL,
// which would write scheduled_at = NULL and violate NOT NULL, turning a normal
// transient failure into an exception that leaves the row stuck in PROCESSING
// until its lease expires.
export async function completeAccountEmailOutbox(
  env: any,
  {
    id,
    leaseVersion,
    status,
    error,
    retryInSeconds,
    provider,
    providerMessageId,
    providerLatencyMs,
    deliveryStatus,
    failureClass,
    incrementDeferred
  }: {
    id: string;
    leaseVersion: number | string;
    status: 'SENT' | 'FAILED' | 'PENDING';
    error?: string | null;
    retryInSeconds?: number | null;
    provider?: string | null;
    providerMessageId?: string | null;
    providerLatencyMs?: number | null;
    deliveryStatus?: string | null;
    failureClass?: string | null;
    incrementDeferred?: boolean;
  }
): Promise<boolean> {
  return withPostgresTransaction(env, async (client) => {
    try {
      await client.query('SAVEPOINT sp_outbox_v3');
      const res = await client.query(
        `UPDATE public.account_email_outbox
            SET status = $3,
                sent_at = CASE WHEN $3 = 'SENT' THEN now() ELSE sent_at END,
                terminal_at = CASE WHEN $3 IN ('SENT', 'FAILED') THEN now() ELSE NULL END,
                last_error = CASE WHEN $4::text IS NULL THEN last_error ELSE left($4::text, ${MAX_ERROR_CHARS}) END,
                scheduled_at = CASE WHEN $3 = 'PENDING' THEN now() + ((COALESCE($5::int, ${ACCOUNT_EMAIL_RETRY_SECONDS[0]}) || ' seconds')::interval) ELSE scheduled_at END,
                provider = COALESCE($6::text, provider),
                provider_message_id = COALESCE($7::text, provider_message_id),
                provider_latency_ms = COALESCE($8::int, provider_latency_ms),
                delivery_status = COALESCE($9::text, delivery_status),
                failure_class = CASE WHEN $3 = 'SENT' THEN NULL ELSE COALESCE($10::text, failure_class) END,
                deferred_count = COALESCE(deferred_count, 0) + $11::int,
                lease_expires_at = NULL,
                worker_id = NULL
          WHERE id = $1 AND lease_version = $2 AND status = 'PROCESSING'`,
        [
          id,
          leaseVersion,
          status,
          error ?? null,
          retryInSeconds ?? null,
          provider ?? null,
          providerMessageId ?? null,
          providerLatencyMs ?? null,
          deliveryStatus ?? null,
          failureClass ?? null,
          incrementDeferred ? 1 : 0
        ]
      );
      await client.query('RELEASE SAVEPOINT sp_outbox_v3');
      return res.rowCount === 1;
    } catch (colErr: any) {
      if (colErr?.code !== '42703') throw colErr;
      await client.query('ROLLBACK TO SAVEPOINT sp_outbox_v3');
      try {
        await client.query('SAVEPOINT sp_outbox_v2');
        const res = await client.query(
          `UPDATE public.account_email_outbox
              SET status = $3,
                  sent_at = CASE WHEN $3 = 'SENT' THEN now() ELSE sent_at END,
                  terminal_at = CASE WHEN $3 IN ('SENT', 'FAILED') THEN now() ELSE NULL END,
                  last_error = CASE WHEN $4::text IS NULL THEN last_error ELSE left($4::text, ${MAX_ERROR_CHARS}) END,
                  scheduled_at = CASE WHEN $3 = 'PENDING' THEN now() + ((COALESCE($5::int, ${ACCOUNT_EMAIL_RETRY_SECONDS[0]}) || ' seconds')::interval) ELSE scheduled_at END,
                  provider = COALESCE($6::text, provider),
                  provider_message_id = COALESCE($7::text, provider_message_id),
                  provider_latency_ms = COALESCE($8::int, provider_latency_ms),
                  lease_expires_at = NULL,
                  worker_id = NULL
            WHERE id = $1 AND lease_version = $2 AND status = 'PROCESSING'`,
          [id, leaseVersion, status, error ?? null, retryInSeconds ?? null, provider ?? null, providerMessageId ?? null, providerLatencyMs ?? null]
        );
        await client.query('RELEASE SAVEPOINT sp_outbox_v2');
        return res.rowCount === 1;
      } catch (legacyErr: any) {
        if (legacyErr?.code !== '42703') throw legacyErr;
        await client.query('ROLLBACK TO SAVEPOINT sp_outbox_v2');
        const res = await client.query(
          `UPDATE public.account_email_outbox
              SET status = $3,
                  sent_at = CASE WHEN $3 = 'SENT' THEN now() ELSE sent_at END,
                  terminal_at = CASE WHEN $3 IN ('SENT', 'FAILED') THEN now() ELSE NULL END,
                  last_error = CASE WHEN $4::text IS NULL THEN last_error ELSE left($4::text, ${MAX_ERROR_CHARS}) END,
                  scheduled_at = CASE WHEN $3 = 'PENDING' THEN now() + ((COALESCE($5::int, ${ACCOUNT_EMAIL_RETRY_SECONDS[0]}) || ' seconds')::interval) ELSE scheduled_at END,
                  lease_expires_at = NULL,
                  worker_id = NULL
            WHERE id = $1 AND lease_version = $2 AND status = 'PROCESSING'`,
          [id, leaseVersion, status, error ?? null, retryInSeconds ?? null]
        );
        return res.rowCount === 1;
      }
    }
  });
}

export async function purgeAccountEmailOutbox(env: any, limit = ACCOUNT_EMAIL_PURGE_LIMIT): Promise<number> {
  return withPostgresTransaction(env, async (client) => {
    const res = await client.query(`SELECT public.purge_account_email_outbox($1) AS removed`, [limit]);
    return Number(res.rows[0]?.removed ?? 0);
  });
}

/**
 * Counts pre-existing FAILED notice rows so the composed endpoint can keep
 * signalling a terminal delivery failure from a previous round (this run's
 * `failed` counter only covers rows it claimed). Returns only a number, never
 * an address. `error` lets the caller degrade when the read itself fails.
 */
export async function countOutstandingAccountEmailFailures(env: any): Promise<{ failed: number; error: boolean }> {
  try {
    return await withPostgresTransaction(env, async (client) => {
      const res = await client.query(`SELECT count(*)::int AS failed FROM public.account_email_outbox WHERE status = 'FAILED'`);
      return { failed: Number(res.rows[0]?.failed ?? 0), error: false };
    });
  } catch {
    return { failed: 0, error: true };
  }
}

export interface AccountOutboxStats {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  // Rows whose fenced completion matched no row because a newer worker owns
  // them now. They are neither counted as sent nor deleted: the stored row keeps
  // its real state, so a lost lease never hides a delivery or a failure.
  skipped: number;
  purged: number;
  lastError: string | null;
}

const EMPTY_STATS: AccountOutboxStats = { claimed: 0, sent: 0, retried: 0, failed: 0, skipped: 0, purged: 0, lastError: null };

// Claim -> send (outside the transaction) -> fenced completion, one row at a
// time so a single bad row cannot abort the batch.
export async function processAccountEmailOutbox({
  env,
  limit = 10,
  workerId,
  leaseSeconds = 120,
  send
}: {
  env?: any;
  limit?: number;
  workerId: string;
  leaseSeconds?: number;
  send?: typeof sendBrevoEmail;
}): Promise<AccountOutboxStats> {
  const stats: AccountOutboxStats = { ...EMPTY_STATS };
  const claimed = await claimAccountEmailOutbox(env, limit, workerId, leaseSeconds);
  stats.claimed = claimed.length;

  for (const row of claimed) {
    let status: 'SENT' | 'FAILED' | 'PENDING';
    let error: string | null = null;
    let retryInSeconds: number | null = null;
    let provider: string | null = null;
    let providerMessageId: string | null = null;
    let providerLatencyMs: number | null = null;
    let deliveryStatus: string | null;
    let failureClass: string | null = null;
    let incrementDeferred = false;

    try {
      const result = send
        ? await send({
            toEmail: row.recipient_email,
            subject: row.subject,
            htmlContent: row.html_body,
            textContent: row.text_body ?? undefined,
            customHeaders: { 'X-Provider-Request-Key': `${row.id}:${row.lease_version}` },
            tags: ['email-change-notice']
          })
        : await sendTransactionalEmail({
            eventType: 'ACCOUNT_EMAIL_CHANGE_NOTICE',
            toEmail: row.recipient_email,
            subject: row.subject,
            htmlContent: row.html_body,
            textContent: row.text_body ?? undefined,
            customHeaders: { 'X-Provider-Request-Key': `${row.id}:${row.lease_version}` },
            tags: ['email-change-notice'],
            outboxId: row.id,
            expiresAt: (row as any).expires_at ?? undefined,
            platformEnv: env
          });
      provider = (result as any)?.provider || null;
      providerMessageId = result.messageId || null;
      providerLatencyMs = typeof (result as any)?.latencyMs === 'number' ? Math.round((result as any).latencyMs) : null;
      if (result.success) {
        status = 'SENT';
        deliveryStatus = providerMessageId ? 'ACCEPTED' : 'ACCEPTED_NO_ID';
      } else {
        const disp = computeOutboxRetryDisposition(result, {
          attempts: Number(row.attempts),
          createdAt: (row as any).created_at,
          fallbackBackoffSeconds: nextRetrySeconds(Number(row.attempts))
        });
        // Preserve account_email_outbox CHECK (status IN ('PENDING','PROCESSING','SENT','FAILED'))
        // while keeping DELIVERY_UNCERTAIN recorded in delivery_status/failure_class without blind resend.
        status = disp.status === 'DELIVERY_UNCERTAIN' ? 'FAILED' : disp.status;
        deliveryStatus = disp.status === 'DELIVERY_UNCERTAIN' ? 'DELIVERY_UNCERTAIN' : disp.deliveryStatus;
        failureClass = disp.failureClass;
        retryInSeconds = status === 'PENDING' ? disp.retryAfterSeconds : null;
        incrementDeferred = disp.incrementDeferred;
        error = result.error || (status === 'FAILED' ? 'delivery_failed_or_uncertain' : 'transient_failure');
      }
    } catch (err: any) {
      // No payload, no address: only the error class is persisted.
      error = err?.name || 'send_threw';
      failureClass = 'TRANSIENT';
      if (Number(row.attempts) >= ACCOUNT_EMAIL_MAX_ATTEMPTS) {
        status = 'FAILED';
        deliveryStatus = 'FAILED';
      } else {
        status = 'PENDING';
        deliveryStatus = 'RETRYING';
        retryInSeconds = nextRetrySeconds(Number(row.attempts));
      }
    }

    // A lease lost to another worker lands here as false: the newer worker owns
    // the row, so this late result is neither a delivery nor a failure of the
    // stored row. Count it separately instead of inflating `sent`, and leave the
    // row (and any FAILED evidence) visible in the table.
    const persisted = await completeAccountEmailOutbox(env, {
      id: row.id,
      leaseVersion: row.lease_version,
      status,
      error,
      retryInSeconds,
      provider,
      providerMessageId,
      providerLatencyMs,
      deliveryStatus,
      failureClass,
      incrementDeferred
    });
    if (!persisted) {
      stats.skipped += 1;
      continue;
    }
    if (status === 'SENT') stats.sent += 1;
    else if (status === 'PENDING') stats.retried += 1;
    else stats.failed += 1;
  }

  try {
    stats.purged = await purgeAccountEmailOutbox(env);
  } catch (err: any) {
    stats.lastError = err?.name || 'purge_failed';
  }

  return stats;
}

// The primitive the internal endpoint must await alongside the scan work:
// it never rejects, so a broken outbox cannot take the scan round down and a
// broken scan round cannot hide the account outbox result (use Promise.allSettled).
export async function runAccountOutboxIsolated(options: Parameters<typeof processAccountEmailOutbox>[0]): Promise<AccountOutboxStats> {
  try {
    return await processAccountEmailOutbox(options);
  } catch (err: any) {
    return { ...EMPTY_STATS, lastError: err?.name || 'account_outbox_failed' };
  }
}
