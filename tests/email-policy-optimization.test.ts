import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(),
  sendBrevoEmail: vi.fn(),
  sendSendPulseEmail: vi.fn(),
  sendMailjetEmail: vi.fn(),
  sendResendEmail: vi.fn()
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql,
  yugabyteQuery: mocks.executePostgresSql
}));

vi.mock('$lib/server/brevo', () => ({
  sendBrevoEmail: mocks.sendBrevoEmail
}));

vi.mock('$lib/server/providers/sendpulse', () => ({
  sendSendPulseEmail: mocks.sendSendPulseEmail
}));

vi.mock('$lib/server/providers/mailjet', () => ({
  sendMailjetEmail: mocks.sendMailjetEmail
}));

vi.mock('$lib/server/providers/resend', () => ({
  sendResendEmail: mocks.sendResendEmail
}));

vi.mock('$env/dynamic/private', () => ({
  env: {}
}));

import {
  createNotification,
  isReaderActivityEmailDisabled,
  processPendingEmailOutbox,
  type NotificationType
} from '../src/lib/server/notifications';
import { createScanNotification, type ScanNotificationType } from '../src/lib/server/scan-notifications';
import { dispatchMentions } from '../src/lib/server/mentions';

const RECIPIENT_ID = '11111111-1111-4111-8111-111111111111';
const ACTOR_ID = '22222222-2222-4222-8222-222222222222';
const SCAN_ID = '33333333-3333-4333-8333-333333333333';

function setupNotificationMockDb(prefs: Record<string, boolean> = {
  email_new_chapters: true,
  email_mentions: true,
  email_replies: true,
  email_activity: true,
  inapp_new_chapters: true,
  inapp_mentions: true,
  inapp_replies: true,
  inapp_activity: true
}) {
  const outbox: any[] = [];
  let seq = 0;

  mocks.executePostgresSql.mockImplementation(async (sql: string, params: any[] = []) => {
    const q = String(sql);
    if (q.includes('FROM public.member_notification_preferences')) {
      return { rows: [prefs] };
    }
    if (q.includes('FROM auth.users') || q.includes('FROM public."user"')) {
      return { rows: [{ email: 'member@projectnox.test', name: 'Membro Nox' }] };
    }
    if (q.includes('FROM public.members') && q.includes('ANY($1::text[])')) {
      return { rows: [{ id: RECIPIENT_ID, username: 'leitor', display_name: 'Leitor' }] };
    }
    if (q.includes('FROM public.members')) {
      return { rows: [{ display_name: 'Membro Nox', username: 'membronox' }] };
    }
    if (q.includes('INSERT INTO public.notifications')) {
      seq += 1;
      return { rows: [{ id: `notif-${seq}` }] };
    }
    if (q.includes('SELECT public.create_scan_notification_ysql')) {
      seq += 1;
      return { rows: [{ result: { success: true, idempotent: false, notification_id: `scan-notif-${seq}` } }] };
    }
    if (q.includes('INSERT INTO public.scan_email_outbox_ysql')) {
      const id = `outbox-${outbox.length + 1}`;
      const isWithText = q.includes('text_body');
      const row = isWithText
        ? {
            id,
            scan_id: params[0],
            recipient_user_id: params[1],
            recipient_email: params[2],
            subject: params[3],
            html_body: params[4],
            text_body: params[5],
            priority: params[6],
            idempotency_key: params[7],
            attempts: 1,
            status: 'PROCESSING'
          }
        : {
            id,
            scan_id: params[0],
            recipient_user_id: params[1],
            recipient_email: params[2],
            subject: params[3],
            html_body: params[4],
            priority: params[5],
            idempotency_key: params[6],
            attempts: 1,
            status: 'PROCESSING'
          };
      outbox.push(row);
      return { rows: [{ id }] };
    }
    if (q.includes('claim_scan_email_outbox_ysql')) {
      return { rows: outbox.splice(0, outbox.length) };
    }
    return { rows: [] };
  });

  return { outbox };
}

describe('Project Nox email audit & quota optimization policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendBrevoEmail.mockResolvedValue({ success: true, status: 201, messageId: 'brevo-msg-1' });
    mocks.sendSendPulseEmail.mockResolvedValue({ success: true, status: 201, provider: 'sendpulse', messageId: 'sp-msg-1' });
    mocks.sendMailjetEmail.mockResolvedValue({ success: true, status: 200, provider: 'mailjet', messageId: 'mj-msg-1' });
    mocks.sendResendEmail.mockResolvedValue({ success: true, status: 200, provider: 'resend', messageId: 'rs-msg-1' });
  });

  it('keeps reader chapter, work, reply, and social notifications in-app only with zero emails', async () => {
    const readerTypes: NotificationType[] = [
      'NEW_CHAPTER',
      'CHAPTER_PUBLISHED',
      'BULK_CHAPTERS',
      'NEW_WORK',
      'WORK_UPDATED',
      'REPLY_COMMENT',
      'COMMENT',
      'LEVEL_UP',
      'ACHIEVEMENT',
      'DEADLINE_EXTENDED',
      'SCAN_CHAPTER_PUBLISHED',
      'MURAL_POST',
      'LIKE',
      'REACTION',
      'GENERIC'
    ];

    for (const type of readerTypes) {
      expect(isReaderActivityEmailDisabled(type)).toBe(true);
      const { outbox } = setupNotificationMockDb();

      const res = await createNotification(
        {
          recipientUserId: RECIPIENT_ID,
          actorUserId: type === 'LEVEL_UP' || type === 'ACHIEVEMENT' ? null : ACTOR_ID,
          type,
          title: `Evento ${type}`,
          body: `Conteúdo de ${type}`,
          deepLink: '/catalogo'
        },
        { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
      );

      expect(res.notificationId).toBeTruthy();
      expect(res.emailQueued).toBe(false);
      expect(outbox).toHaveLength(0);
    }

    expect(mocks.sendBrevoEmail).not.toHaveBeenCalled();
  });

  it('delivers comment @mentions and comment replies in-app with zero email dispatch', async () => {
    const { outbox } = setupNotificationMockDb();

    const mentionRes = await dispatchMentions({
      locals: { user: { id: ACTOR_ID, username: 'autor' } } as any,
      authorId: ACTOR_ID,
      text: 'Olha isso @leitor!',
      deepLink: '/obra/solo#comment-1',
      context: 'Solo Leveling',
      contextType: 'COMMENT',
      commentId: '44444444-4444-4444-8444-444444444444'
    });

    expect(mentionRes).toEqual({ count: 1, notifiedUserIds: [RECIPIENT_ID] });
    expect(outbox).toHaveLength(0);

    const scanReplyRes = await createScanNotification({
      recipientUserId: RECIPIENT_ID,
      actorUserId: ACTOR_ID,
      type: 'REPLY_COMMENT',
      title: 'Responderam ao seu comentário na página da Scan',
      body: 'Obrigado pelo feedback!',
      deepLink: '/scans/demo#comment-1',
      scanId: SCAN_ID,
      dedupeKey: 'scan_comm_reply:1:2',
      platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    });

    expect(scanReplyRes).toMatchObject({ emailQueued: false });
    expect(scanReplyRes.notificationId).toBeTruthy();
    expect(outbox).toHaveLength(0);
    expect(mocks.sendBrevoEmail).not.toHaveBeenCalled();
  });

  it('preserves all Scan Pipeline emails even when user disables reader email prefs', async () => {
    const allEmailDisabledPrefs = {
      email_new_chapters: false,
      email_mentions: false,
      email_replies: false,
      email_activity: false,
      inapp_new_chapters: false,
      inapp_mentions: false,
      inapp_replies: false,
      inapp_activity: false
    };

    const globalPipelineTypes: NotificationType[] = [
      'STAGE_READY',
      'TASK_ASSIGNED',
      'TASK_REMINDER_STALE',
      'STAGE_UNCLAIMED_REMINDER',
      'DEADLINE_WARNING',
      'STAGE_DEVOLVED',
      'SCAN_INVITE',
      'SCAN_ROLE_UPDATED',
      'SCAN_MEMBER_REMOVED',
      'SCAN_OWNERSHIP_TRANSFER',
      'STAFF_ROLE_UPDATED',
      'QC_ISSUE',
      'APPLICATION',
      'APPLICATION_UPDATE',
      'MURAL_POST',
      'TICKET_SCAN_APPLICATION',
      'TICKET_REPORT',
      'TICKET_MODERATION',
      'TICKET_WORK_REQUEST',
      'TICKET_ASSIGNED'
    ];

    for (const type of globalPipelineTypes) {
      expect(isReaderActivityEmailDisabled(type, { scanId: SCAN_ID, entityType: type === 'MURAL_POST' ? 'SCAN_MURAL' : undefined })).toBe(false);
      const { outbox } = setupNotificationMockDb(allEmailDisabledPrefs);
      const res = await createNotification(
        {
          recipientUserId: RECIPIENT_ID,
          actorUserId: ACTOR_ID,
          type,
          title: `Pipeline ${type}`,
          body: 'Nova etapa disponível na scan.',
          deepLink: `/scan?id=${SCAN_ID}&tab=pipeline`,
          scanId: SCAN_ID
        },
        { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
      );

      expect(res.notificationId).toBeTruthy();
      expect(res.emailQueued).toBe(true);
      expect(outbox).toHaveLength(1);
    }

    const scanHelperTypes: ScanNotificationType[] = [
      'STAGE_READY',
      'TASK_ASSIGNED',
      'TASK_REMINDER_STALE',
      'STAGE_UNCLAIMED_REMINDER',
      'DEADLINE_WARNING',
      'SCAN_INVITE',
      'SCAN_ROLE_UPDATED',
      'SCAN_MEMBER_REMOVED',
      'SCAN_OWNERSHIP_TRANSFER',
      'QC_ISSUE',
      'APPLICATION',
      'APPLICATION_UPDATE'
    ];

    for (const type of scanHelperTypes) {
      const { outbox } = setupNotificationMockDb(allEmailDisabledPrefs);
      const res = await createScanNotification({
        recipientUserId: RECIPIENT_ID,
        actorUserId: ACTOR_ID,
        type,
        title: `Scan ${type}`,
        body: 'Etapa pronta.',
        deepLink: `/scan?id=${SCAN_ID}`,
        scanId: SCAN_ID,
        dedupeKey: `scan:${type}:1`,
        platform: { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
      });

      expect(res.notificationId).toBeTruthy();
      expect(res.emailQueued).toBe(true);
      expect(outbox).toHaveLength(1);
    }

    const { outbox } = setupNotificationMockDb(allEmailDisabledPrefs);
    await createNotification(
      {
        recipientUserId: RECIPIENT_ID,
        actorUserId: ACTOR_ID,
        type: 'STAGE_READY',
        title: 'Typeset liberado',
        body: 'Tradução concluída.',
        deepLink: `/scan?id=${SCAN_ID}&tab=pipeline`,
        scanId: SCAN_ID
      },
      { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
    );
    expect(outbox).toHaveLength(1);
    const drained = await processPendingEmailOutbox(10, undefined, { HYPERDRIVE: { connectionString: 'postgres://isolated' } });
    expect(drained).toMatchObject({ processed: 1, sent: 1, failed: 0 });
    expect(mocks.sendSendPulseEmail).toHaveBeenCalledOnce();
    expect(mocks.sendBrevoEmail).not.toHaveBeenCalled();
  });

  it('preserves all Account and Security emails', async () => {
    const securityTypes: NotificationType[] = [
      'SECURITY_PASSWORD_CHANGED',
      'SECURITY_2FA_ENABLED',
      'SECURITY_2FA_DISABLED',
      'SECURITY_RECOVERY_CODES_REGENERATED'
    ];

    for (const type of securityTypes) {
      const { outbox } = setupNotificationMockDb({
        email_new_chapters: false,
        email_mentions: false,
        email_replies: false,
        email_activity: false,
        inapp_new_chapters: false,
        inapp_mentions: false,
        inapp_replies: false,
        inapp_activity: false
      });

      const res = await createNotification(
        {
          recipientUserId: RECIPIENT_ID,
          type,
          title: `Alerta ${type}`,
          body: 'Ação de segurança executada.',
          deepLink: '/me?tab=settings',
          priority: 'URGENT'
        },
        { env: { HYPERDRIVE: { connectionString: 'postgres://isolated' } } }
      );

      expect(res.notificationId).toBeTruthy();
      expect(res.emailQueued).toBe(true);
      expect(outbox).toHaveLength(1);
    }

    // Confirm transactional auth/account mailers remain wired and never blocked by reader flags.
    const authServer = readFileSync(resolve('src/routes/[auth=auth]/+page.server.ts'), 'utf8');
    const meServer = readFileSync(resolve('src/routes/me/+page.server.ts'), 'utf8');
    const accountSecurity = readFileSync(resolve('src/lib/server/account-security.ts'), 'utf8');
    const actionServer = readFileSync(resolve('src/routes/api/action/+server.ts'), 'utf8');
    const scanPageServer = readFileSync(resolve('src/routes/scans/[slug]/+page.server.ts'), 'utf8');

    expect(authServer).toContain("type: 'AUTH_CONFIRMATION'");
    expect(authServer).toContain("type: 'AUTH_RECOVERY'");
    expect(meServer).toContain("type: 'AUTH_EMAIL_CHANGE'");
    expect(accountSecurity).toContain('enqueueAccountEmailNotice');
    expect(actionServer).toMatch(/type:\s*'REPLY_COMMENT'[\s\S]*skipEmail:\s*true/);
    expect(scanPageServer).toMatch(/type:\s*"REPLY_COMMENT"[\s\S]*skipEmail:\s*true/);
  });

  it('SQL migration disables new chapter emails at DB source while draining pending reader queues safely', async () => {
    const db = new PGlite();
    const preSchema = readFileSync(resolve('tests/fixtures/chapter-email-schema-pre.sql'), 'utf8');
    const relayMig = readFileSync(resolve('supabase/migrations/20261201090000_chapter_email_relay.sql'), 'utf8');
    const prefsMig = readFileSync(resolve('supabase/migrations/20261201130000_notifications_preferences_and_chapter_publish.sql'), 'utf8');
    const disableMig = readFileSync(resolve('supabase/migrations/20261202010000_disable_reader_activity_emails.sql'), 'utf8');

    await db.exec(preSchema);
    await db.exec(`
      ALTER TABLE public.chapters
        ADD COLUMN IF NOT EXISTS display_number text,
        ADD COLUMN IF NOT EXISTS origin text,
        ADD COLUMN IF NOT EXISTS is_fresh_release boolean DEFAULT false;
      CREATE TABLE IF NOT EXISTS public.pages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        chapter_id uuid NOT NULL REFERENCES public.chapters(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS public.account_email_outbox (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        status text NOT NULL DEFAULT 'PENDING'
      );
    `);
    await db.exec(relayMig);
    await db.exec(prefsMig);

    const W1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const C1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const SEC_NOTIF = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const SCAN_NOTIF = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const READER_NOTIF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    await db.query(
      `INSERT INTO auth.users (id, email) VALUES ($1, 'reader@nox.test'), ($2, 'worker@nox.test') ON CONFLICT (id) DO NOTHING`,
      [RECIPIENT_ID, ACTOR_ID]
    );
    await db.query(
      `INSERT INTO public.members (id, username, display_name) VALUES ($1, 'reader', 'Reader'), ($2, 'worker', 'Worker') ON CONFLICT (id) DO NOTHING`,
      [RECIPIENT_ID, ACTOR_ID]
    );
    await db.query(`INSERT INTO public.scans (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`, [SCAN_ID]);
    await db.query(`INSERT INTO public.works (id, title, published) VALUES ($1, 'Obra Teste', true) ON CONFLICT (id) DO NOTHING`, [W1]);
    await db.query(`INSERT INTO public.library (user_id, work_id, following, favorite) VALUES ($1, $2, true, false) ON CONFLICT (user_id, work_id) DO NOTHING`, [RECIPIENT_ID, W1]);

    // Pre-existing queued rows before migration: 1 reader reply, 1 security alert, 1 scan pipeline stage, 1 account outbox.
    await db.query(
      `INSERT INTO public.notifications (id, user_id, kind, type, title, body, href, dedupe_key)
       VALUES
         ($1, $4, 'reply_comment', 'REPLY_COMMENT', 'Resposta', 'Oi', '/', 'pre-reader-1'),
         ($2, $4, 'security', 'SECURITY_PASSWORD_CHANGED', 'Senha', 'Alterada', '/', 'pre-sec-1'),
         ($3, $5, 'stage_ready', 'STAGE_READY', 'Typeset', 'Pronto', '/', 'pre-scan-1')`,
      [READER_NOTIF, SEC_NOTIF, SCAN_NOTIF, RECIPIENT_ID, ACTOR_ID]
    );
    await db.query(
      `INSERT INTO public.scan_email_outbox_ysql (scan_id, recipient_user_id, recipient_email, subject, html_body, status, idempotency_key)
       VALUES
         (NULL, $1, 'reader@nox.test', 'Resposta comentário', '<p>r</p>', 'PENDING', 'email:' || $3),
         (NULL, $1, 'reader@nox.test', 'Senha alterada', '<p>s</p>', 'PENDING', 'email:' || $4),
         ($6, $2, 'worker@nox.test', 'Typeset pronto', '<p>t</p>', 'PENDING', 'email:' || $5)`,
      [RECIPIENT_ID, ACTOR_ID, READER_NOTIF, SEC_NOTIF, SCAN_NOTIF, SCAN_ID]
    );
    await db.query(`INSERT INTO public.account_email_outbox (status) VALUES ('PENDING')`);

    // Apply optimization migration
    await db.exec(disableMig);

    // 1. Publishing a fresh chapter creates in-app notification with email_state = 'NONE' and 0 email outbox rows.
    await db.query(
      `INSERT INTO public.chapters (id, work_id, number, title, published_at, origin, is_fresh_release)
       VALUES ($1, $2, 1, 'Cap 1', NULL, 'IMPORTER', true)`,
      [C1, W1]
    );
    await db.query(`INSERT INTO public.pages (chapter_id) VALUES ($1)`, [C1]);
    await db.query(`UPDATE public.chapters SET published_at = now() WHERE id = $1`, [C1]);

    const chapNotif = await db.query<{ type: string; email_state: string }>(
      `SELECT type, email_state FROM public.notifications WHERE user_id = $1 AND type = 'NEW_CHAPTER'`,
      [RECIPIENT_ID]
    );
    expect(chapNotif.rows).toHaveLength(1);
    expect(chapNotif.rows[0].email_state).toBe('NONE');

    // 2. Pre-existing reader outbox row was cancelled; scan + security + account rows stay PENDING.
    const outboxStates = await db.query<{ idempotency_key: string; status: string; delivery_status: string }>(
      `SELECT idempotency_key, status, delivery_status FROM public.scan_email_outbox_ysql`
    );
    const byKey = new Map(outboxStates.rows.map((r) => [r.idempotency_key, r]));
    expect(byKey.get(`email:${READER_NOTIF}`)).toMatchObject({ status: 'CANCELLED', delivery_status: 'SKIPPED' });
    expect(byKey.get(`email:${SEC_NOTIF}`)).toMatchObject({ status: 'PENDING', delivery_status: 'QUEUED' });
    expect(byKey.get(`email:${SCAN_NOTIF}`)).toMatchObject({ status: 'PENDING', delivery_status: 'QUEUED' });

    const accOutbox = await db.query<{ status: string }>(`SELECT status FROM public.account_email_outbox`);
    expect(accOutbox.rows[0].status).toBe('PENDING');

    // 3. Running relay manually enqueues 0 new emails.
    const enqRes = await db.query<{ cnt: number }>(`SELECT public.enqueue_pending_chapter_emails_ysql(50) AS cnt`);
    expect(Number(enqRes.rows[0].cnt)).toBe(0);
    const totalOutbox = await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.scan_email_outbox_ysql`);
    expect(totalOutbox.rows[0].c).toBe(3);
  });
});
