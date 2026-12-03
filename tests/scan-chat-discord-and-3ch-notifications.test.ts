import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const mocks = vi.hoisted(() => ({
  executeYugabyteSql: vi.fn(async (): Promise<{ rows: any[]; rowCount: number }> => ({ rows: [], rowCount: 0 })),
  resolveRecipientContact: vi.fn(async (uid: string) => ({
    email: uid === 'u-no-email' ? null : `${uid}@test.projectnox.local`,
    name: `User ${uid}`
  })),
  processPendingEmailOutbox: vi.fn(async () => ({ processed: 1, sent: 1 })),
  canDispatchOutboxImmediately: vi.fn(() => false),
  scheduleImmediateOutboxTask: vi.fn()
}));

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: mocks.executeYugabyteSql
}));

vi.mock('$lib/server/recipient-identity', () => ({
  resolveRecipientContact: mocks.resolveRecipientContact
}));

vi.mock('$lib/server/notifications', () => ({
  processPendingEmailOutbox: mocks.processPendingEmailOutbox
}));

vi.mock('$lib/server/immediate-outbox', () => ({
  canDispatchOutboxImmediately: mocks.canDispatchOutboxImmediately,
  scheduleImmediateOutboxTask: mocks.scheduleImmediateOutboxTask
}));

import {
  assertScanChatManager,
  canUserAccessChannel,
  isScanLeaderRole,
  slugifyChannelName
} from '../src/lib/server/scan-chat-admin';
import { createScanNotification } from '../src/lib/server/scan-notifications';
import { dispatchScanMentions } from '../src/lib/server/scan-mentions';

function readRepo(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), 'utf8');
}

describe('P0 Discord Chat Categories & Strict Scan RBAC', () => {
  beforeEach(() => {
    mocks.executeYugabyteSql.mockReset();
  });

  it('recognizes OWNER, ADMIN and MANAGER as Scan leaders (excluding global MODERATOR/MEMBER)', () => {
    expect(isScanLeaderRole('OWNER')).toBe(true);
    expect(isScanLeaderRole('ADMIN')).toBe(true);
    expect(isScanLeaderRole('MANAGER')).toBe(true);
    expect(isScanLeaderRole('manager')).toBe(true);
    expect(isScanLeaderRole('MODERATOR')).toBe(false);
    expect(isScanLeaderRole('MEMBER')).toBe(false);
    expect(isScanLeaderRole('UPLOADER')).toBe(false);
    expect(isScanLeaderRole(null)).toBe(false);
  });

  it('verifies assertScanChatManager queries scan_members strictly with non-hidden leadership filter', async () => {
    mocks.executeYugabyteSql.mockResolvedValueOnce({ rows: [{ role: 'MANAGER' }], rowCount: 1 });
    const okManager = await assertScanChatManager('scan-1', 'user-mgr');
    expect(okManager).toEqual({ role: 'MANAGER' });
    const [sql, params] = mocks.executeYugabyteSql.mock.calls[0] as unknown as [string, any[]];
    expect(sql).toContain("role IN ('OWNER', 'ADMIN', 'MANAGER')");
    expect(sql).toContain('COALESCE(hidden_by_admin, false) = false');
    expect(params).toEqual(['scan-1', 'user-mgr']);

    mocks.executeYugabyteSql.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const deniedGlobalMod = await assertScanChatManager('scan-1', 'global-mod');
    expect(deniedGlobalMod).toBeNull();
  });

  it('enforces private channel access by allowed_roles and allowed_position_ids', () => {
    const publicCh = { is_private: false, allowed_roles: [], allowed_position_ids: [] };
    expect(canUserAccessChannel(publicCh, 'MEMBER', [])).toBe(true);

    const privRoleCh = {
      is_private: true,
      allowed_roles: ['OWNER', 'ADMIN'],
      allowed_position_ids: ['pos-trad']
    };
    expect(canUserAccessChannel(privRoleCh, 'OWNER', [])).toBe(true);
    expect(canUserAccessChannel(privRoleCh, 'MANAGER', [])).toBe(true);
    expect(canUserAccessChannel(privRoleCh, 'MEMBER', ['pos-trad'])).toBe(true);
    expect(canUserAccessChannel(privRoleCh, 'MEMBER', ['pos-clean'])).toBe(false);
    expect(canUserAccessChannel(privRoleCh, null, ['pos-trad'])).toBe(false);

    expect(slugifyChannelName('Equipe de Tradução #1!')).toBe('equipe-de-traducao-1');
  });

  it('executes freeform category migration on PG and preserves channels & messages on safe category delete', async () => {
    const db = new PGlite();
    await db.exec(`
      CREATE TABLE public.members (
        id uuid PRIMARY KEY,
        username text
      );
      CREATE TABLE public.scans (
        id uuid PRIMARY KEY,
        name text NOT NULL
      );
      CREATE TABLE public.scan_channels (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scan_id uuid NOT NULL,
        name text NOT NULL,
        slug text,
        category text DEFAULT 'GERAL',
        type text DEFAULT 'CHAT',
        display_order integer DEFAULT 0,
        is_archived boolean DEFAULT false,
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.scan_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scan_id uuid NOT NULL,
        channel_id uuid NOT NULL REFERENCES public.scan_channels(id) ON DELETE CASCADE,
        user_id uuid NOT NULL,
        content text NOT NULL,
        deleted_at timestamptz
      );
    `);

    const scanId = '40000000-0000-4000-8000-000000000001';
    const userId = '40000000-0000-4000-8000-000000000002';

    await db.query(`INSERT INTO public.members (id, username) VALUES ($1, 'lider')`, [userId]);
    await db.query(`INSERT INTO public.scans (id, name) VALUES ($1, 'Scan Teste')`, [scanId]);

    await db.query(
      `INSERT INTO public.scan_channels (id, scan_id, name, category, display_order)
       VALUES
         ('40000000-0000-4000-8000-000000000101', $1, 'geral', 'GERAL', 1),
         ('40000000-0000-4000-8000-000000000102', $1, 'traducao', 'Equipe de Tradução', 2)`,
      [scanId]
    );

    const migSql = readRepo('yugabyte/migrations/20261203170000_scan_chat_categories.sql');
    await db.exec(migSql);

    // Backfilled freeform categories preserving mixed case & accents
    const cats = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM public.scan_chat_categories WHERE scan_id = $1 ORDER BY display_order ASC`,
      [scanId]
    );
    expect(cats.rows.map((r) => r.name)).toContain('Equipe de Tradução');

    // Insert message in channel under 'Equipe de Tradução'
    await db.query(
      `INSERT INTO public.scan_messages (scan_id, channel_id, user_id, content)
       VALUES ($1, '40000000-0000-4000-8000-000000000102', $2, 'Mensagem importante preservada')`,
      [scanId, userId]
    );

    // Create a custom category "Projetos Especiais", rename it, and safely delete it with ON DELETE SET NULL check
    const createdCat = await db.query<{ id: string }>(
      `INSERT INTO public.scan_chat_categories (scan_id, name, display_order, created_by)
       VALUES ($1, 'Projetos Especiais', 30, $2) RETURNING id`,
      [scanId, userId]
    );
    const customCatId = createdCat.rows[0].id;

    await db.query(
      `UPDATE public.scan_channels SET category_id = $1, category = 'Projetos Especiais'
       WHERE id = '40000000-0000-4000-8000-000000000102'`,
      [customCatId]
    );

    await db.query(`DELETE FROM public.scan_chat_categories WHERE id = $1`, [customCatId]);

    const chAfter = await db.query<{ category_id: string | null }>(
      `SELECT category_id FROM public.scan_channels WHERE id = '40000000-0000-4000-8000-000000000102'`
    );
    expect(chAfter.rows[0].category_id).toBeNull();

    const msgAfter = await db.query<{ content: string }>(
      `SELECT content FROM public.scan_messages WHERE channel_id = '40000000-0000-4000-8000-000000000102'`
    );
    expect(msgAfter.rows[0].content).toBe('Mensagem importante preservada');
  });

  it('enforces deleteChannel 409 guard and category/RBAC contracts in scan/+page.server.ts and api/scan/chat', () => {
    const serverTs = readRepo('src/routes/scan/+page.server.ts');
    expect(serverTs).toContain('hasMessages: true');
    expect(serverTs).toContain('confirmWithMessages');
    expect(serverTs).toContain('assertScanChatManager(scanId, locals.user.id');
    expect(serverTs).toContain("formData.get('channel_strategy')");
    expect(serverTs).toContain("strategy === 'move'");
    expect(serverTs).toContain('isScanLeaderRole');

    const chatApi = readRepo('src/routes/api/scan/chat/+server.ts');
    expect(chatApi).toContain('around_message_id');
    expect(chatApi).toContain('canUserAccessChannel');
    expect(chatApi).toContain('COALESCE(channel.is_archived, false) = false');
  });
});

describe('P0 3-Channel Notifications (Global + Scan + Brevo) & Responder != Mencionar', () => {
  beforeEach(() => {
    mocks.executeYugabyteSql.mockReset();
    mocks.resolveRecipientContact.mockClear();
    mocks.processPendingEmailOutbox.mockClear();
  });

  it('delivers pipeline event to Global (email_state=NONE), Scan notification, and Brevo outbox without duplicates', async () => {
    mocks.executeYugabyteSql
      .mockResolvedValueOnce({ rows: [{ result: { notification_id: 'sc-n-1', idempotent: false } }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 'gl-n-1' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 'out-1' }], rowCount: 1 });

    const res = await createScanNotification({
      recipientUserId: 'u-typer',
      actorUserId: 'u-trad',
      type: 'STAGE_READY',
      title: 'Typeset liberada',
      body: 'Etapa pronta para assumir.',
      deepLink: '/scan/test-scan?tab=pipeline&stage=typeset',
      scanId: 'scan-1',
      dedupeKey: 'stage_ready:chap-1:typeset:u-typer:v1',
      eventCategory: 'PIPELINE'
    });

    expect(res).toMatchObject({
      notificationId: 'sc-n-1',
      globalNotificationId: 'gl-n-1',
      emailQueued: true,
      outboxId: 'out-1',
      deduped: false
    });

    const globalInsertSql = (mocks.executeYugabyteSql.mock.calls[1] as unknown as [string, any[]])[0];
    const globalInsertParams = (mocks.executeYugabyteSql.mock.calls[1] as unknown as [string, any[]])[1];
    expect(globalInsertSql).toContain('INSERT INTO public.notifications');
    expect(globalInsertSql).toContain("'NONE'");
    expect(globalInsertParams[7]).toBe('scan:scan-1:stage_ready:chap-1:typeset:u-typer:v1');
    expect(mocks.processPendingEmailOutbox).toHaveBeenCalledTimes(1);

    // Duplicate dedupe_key short-circuits cleanly: 0 global duplicates, 0 extra emails
    mocks.executeYugabyteSql.mockResolvedValueOnce({
      rows: [{ result: { notification_id: 'sc-n-1', idempotent: true } }],
      rowCount: 1
    });
    const dupRes = await createScanNotification({
      recipientUserId: 'u-typer',
      actorUserId: 'u-trad',
      type: 'STAGE_READY',
      title: 'Typeset liberada',
      body: 'Etapa pronta para assumir.',
      deepLink: '/scan/test-scan?tab=pipeline&stage=typeset',
      scanId: 'scan-1',
      dedupeKey: 'stage_ready:chap-1:typeset:u-typer:v1',
      eventCategory: 'PIPELINE'
    });
    expect(dupRes).toMatchObject({
      notificationId: 'sc-n-1',
      globalNotificationId: null,
      emailQueued: false,
      deduped: true
    });
    expect(mocks.processPendingEmailOutbox).toHaveBeenCalledTimes(1);
  });

  it('sends 0 emails for plain REPLY_CHAT (skipEmail=true) and REPLY_COMMENT', async () => {
    // Plain reply -> Global + Scan in-app only, 0 Brevo email
    mocks.executeYugabyteSql
      .mockResolvedValueOnce({ rows: [{ result: { notification_id: 'sc-reply-1', idempotent: false } }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 'gl-reply-1' }], rowCount: 1 });

    const replyRes = await createScanNotification({
      recipientUserId: 'u-author',
      actorUserId: 'u-replier',
      type: 'REPLY_CHAT',
      title: 'Respondeu sua mensagem',
      body: 'Combinado!',
      deepLink: '/scan/test-scan?tab=chat#msg-2',
      scanId: 'scan-1',
      dedupeKey: 'reply_chat:msg-2:u-author',
      eventCategory: 'CHAT',
      skipEmail: true
    });
    expect(replyRes.globalNotificationId).toBe('gl-reply-1');
    expect(replyRes.emailQueued).toBe(false);
    expect(mocks.processPendingEmailOutbox).not.toHaveBeenCalled();

    // Public reader comment reply -> strictly 0 Brevo emails even if skipEmail omitted
    mocks.executeYugabyteSql
      .mockResolvedValueOnce({ rows: [{ result: { notification_id: 'sc-pub-1', idempotent: false } }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 'gl-pub-1' }], rowCount: 1 });

    const pubRes = await createScanNotification({
      recipientUserId: 'u-reader',
      actorUserId: 'u-other',
      type: 'REPLY_COMMENT',
      title: 'Resposta em comentário público',
      body: 'Bom capítulo!',
      deepLink: '/obra/x#comment-1',
      scanId: 'scan-1',
      dedupeKey: 'reply_comment:1'
    });
    expect(pubRes.emailQueued).toBe(false);
    expect(mocks.processPendingEmailOutbox).not.toHaveBeenCalled();
  });

  it('dispatches @user and @role mentions across 3 channels only to members allowed in private channels', async () => {
    const tradPosUuid = '50000000-0000-4000-8000-000000000001';
    const allowedUserUuid = '50000000-0000-4000-8000-000000000011';
    const roleMemberUuid = '50000000-0000-4000-8000-000000000012';
    const blockedUserUuid = '50000000-0000-4000-8000-000000000013';

    mocks.executeYugabyteSql.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM public.members WHERE id = $1')) {
        return { rows: [{ display_name: 'Lider', username: 'lider' }], rowCount: 1 };
      }
      if (sql.includes('FROM public.scan_member_positions WHERE scan_id=$1 AND position_id=$2')) {
        return { rows: [{ user_id: roleMemberUuid }], rowCount: 1 };
      }
      if (sql.includes('FROM public.scan_members sm') && sql.includes('mention_type')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM public.scan_members') && sql.includes('user_id = ANY($2::uuid[])') && !sql.includes('LEFT JOIN')) {
        return {
          rows: [{ user_id: allowedUserUuid }, { user_id: roleMemberUuid }, { user_id: blockedUserUuid }],
          rowCount: 3
        };
      }
      if (sql.includes('FROM public.scan_channels')) {
        return {
          rows: [{
            is_private: true,
            allowed_roles: ['OWNER', 'ADMIN', 'MANAGER'],
            allowed_position_ids: [tradPosUuid],
            name: 'Privado Trad'
          }],
          rowCount: 1
        };
      }
      if (sql.includes('FROM public.scan_members sm') && sql.includes('cardinality($4::uuid[])')) {
        return { rows: [{ user_id: allowedUserUuid }, { user_id: roleMemberUuid }], rowCount: 2 };
      }
      if (sql.includes('FROM public.scans WHERE id=$1')) {
        return { rows: [{ name: 'Scan Teste' }], rowCount: 1 };
      }
      if (sql.includes('create_scan_notification_ysql')) {
        return { rows: [{ result: { notification_id: `sc-${Math.random()}`, idempotent: false } }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO public.notifications')) {
        return { rows: [{ id: `gl-${Math.random()}` }], rowCount: 1 };
      }
      if (sql.includes('FROM public.scan_email_outbox_ysql')) {
        return { rows: [{ cnt: 0 }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO public.scan_email_outbox_ysql')) {
        return { rows: [{ id: `out-${Math.random()}` }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const res = await dispatchScanMentions({
      text: 'Oi @u_allowed e @Tradutor e @u_blocked',
      messageId: 'msg-99',
      scanId: 'scan-1',
      channelId: 'ch-priv',
      authorId: 'u-leader',
      deepLink: '/scan/test-scan?tab=chat&channelId=ch-priv#msg-99',
      contextType: 'CHAT',
      mentionsData: [
        { type: 'user', id: allowedUserUuid, label: '@u_allowed' },
        { type: 'position', id: tradPosUuid, label: '@Tradutor' },
        { type: 'user', id: blockedUserUuid, label: '@u_blocked' }
      ]
    });

    expect(res.notifiedUserIds).toEqual([allowedUserUuid, roleMemberUuid]);
    expect(mocks.processPendingEmailOutbox).toHaveBeenCalledTimes(2);
  });
});
