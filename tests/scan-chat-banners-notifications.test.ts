import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

let activeDb: PGlite | null = null;

const mocks = vi.hoisted(() => ({
  executePostgresSql: vi.fn(async (sql: string, params: any[] = []) => {
    if (!activeDb) return { rows: [], rowCount: 0 };
    const res = await activeDb.query(sql, params);
    return {
      rows: res.rows as any[],
      rowCount: typeof res.affectedRows === 'number' ? res.affectedRows : res.rows.length
    };
  }),
  resolveRecipientContact: vi.fn(async (uid: string) => ({
    email: `${uid}@test.projectnox.local`,
    name: `User ${uid}`
  })),
  processPendingEmailOutbox: vi.fn(async () => ({ processed: 0, sent: 0 })),
  canDispatchOutboxImmediately: vi.fn(() => false),
  scheduleImmediateOutboxTask: vi.fn()
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: mocks.executePostgresSql
}));

vi.mock('$lib/server/recipient-identity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/server/recipient-identity')>();
  return {
    ...actual,
    resolveRecipientContact: mocks.resolveRecipientContact
  };
});

vi.mock('$lib/server/notifications', () => ({
  processPendingEmailOutbox: mocks.processPendingEmailOutbox
}));

vi.mock('$lib/server/immediate-outbox', () => ({
  canDispatchOutboxImmediately: mocks.canDispatchOutboxImmediately,
  scheduleImmediateOutboxTask: mocks.scheduleImmediateOutboxTask
}));

import { dispatchScanMentions } from '../src/lib/server/scan-mentions';
import {
  createScanNotification,
  syncScanMessageNotificationPreviews
} from '../src/lib/server/scan-notifications';
import { resolveEquippedCommentBannerVisual } from '../src/lib/comment-banner';
import { CURATED_BANNER_BACKGROUNDS } from '../src/lib/cosmetic-banners';

function readRepo(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), 'utf8');
}

async function setupPGliteSchema() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE public.members (
      id uuid PRIMARY KEY,
      username text NOT NULL,
      display_name text
    );
    CREATE TABLE public.scans (
      id uuid PRIMARY KEY,
      name text NOT NULL,
      slug text
    );
    CREATE TABLE public.scan_members (
      scan_id uuid NOT NULL,
      user_id uuid NOT NULL,
      role text NOT NULL DEFAULT 'MEMBER',
      hidden_by_admin boolean DEFAULT false,
      PRIMARY KEY (scan_id, user_id)
    );
    CREATE TABLE public.scan_positions (
      id uuid PRIMARY KEY,
      scan_id uuid NOT NULL,
      name text NOT NULL
    );
    CREATE TABLE public.scan_member_positions (
      scan_id uuid NOT NULL,
      user_id uuid NOT NULL,
      position_id uuid NOT NULL,
      hidden_by_admin boolean DEFAULT false,
      PRIMARY KEY (scan_id, user_id, position_id)
    );
    CREATE TABLE public.scan_chat_categories (
      id uuid PRIMARY KEY,
      scan_id uuid NOT NULL,
      name text NOT NULL,
      is_private boolean DEFAULT false,
      allowed_roles text[] DEFAULT '{}',
      allowed_position_ids uuid[] DEFAULT '{}',
      allowed_user_ids uuid[] DEFAULT '{}',
      denied_user_ids uuid[] DEFAULT '{}',
      write_mode text DEFAULT 'ALL',
      write_roles text[] DEFAULT '{}',
      write_position_ids uuid[] DEFAULT '{}',
      write_user_ids uuid[] DEFAULT '{}',
      denied_write_user_ids uuid[] DEFAULT '{}'
    );
    CREATE TABLE public.scan_channels (
      id uuid PRIMARY KEY,
      scan_id uuid NOT NULL,
      name text NOT NULL,
      category_id uuid,
      inherit_category_permissions boolean DEFAULT false,
      is_private boolean DEFAULT false,
      allowed_roles text[] DEFAULT '{}',
      allowed_position_ids uuid[] DEFAULT '{}',
      allowed_user_ids uuid[] DEFAULT '{}',
      denied_user_ids uuid[] DEFAULT '{}',
      write_mode text DEFAULT 'ALL',
      write_roles text[] DEFAULT '{}',
      write_position_ids uuid[] DEFAULT '{}',
      write_user_ids uuid[] DEFAULT '{}',
      denied_write_user_ids uuid[] DEFAULT '{}'
    );
    CREATE TABLE public.scan_messages (
      id uuid PRIMARY KEY,
      scan_id uuid NOT NULL,
      channel_id uuid NOT NULL,
      user_id uuid NOT NULL,
      content text NOT NULL,
      mentions jsonb DEFAULT '[]'::jsonb,
      updated_at timestamptz DEFAULT now()
    );
    CREATE TABLE public.scan_notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid NOT NULL,
      user_id uuid NOT NULL,
      type text NOT NULL,
      title text NOT NULL,
      body text NOT NULL,
      deep_link text,
      is_read boolean NOT NULL DEFAULT false,
      read_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      actor_user_id uuid,
      kind text,
      type text NOT NULL,
      title text,
      body text,
      href text,
      dedupe_key text NOT NULL,
      priority text DEFAULT 'NORMAL',
      scan_id uuid,
      context text,
      entity_type text,
      entity_id text,
      email_state text DEFAULT 'NONE',
      read_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (user_id, dedupe_key)
    );
  `);
  await db.exec(readRepo('yugabyte/migrations/20261003030000_scan_notifications_mentions_ysql.sql'));
  return db;
}

describe('Wave 3B: Scan Chat Banners, Pickers & Live Edit Notification Sync', () => {
  beforeEach(() => {
    activeDb = null;
    mocks.processPendingEmailOutbox.mockClear();
  });

  it('hydrates equipped_banner_id fallback in /api/scan/chat and renders bright continuous grouped + thread banners', () => {
    const chatApi = readRepo('src/routes/api/scan/chat/+server.ts');
    expect(chatApi).toContain(
      "COALESCE(NULLIF(author.equipped_comment_banner_id, ''), NULLIF(author.equipped_banner_id, ''))"
    );
    expect(chatApi).toContain("'equipped_banner_id', author.equipped_banner_id");

    const chatTab = readRepo('src/routes/scan/components/ChatTab.svelte');
    const bannerCss = readRepo('src/lib/styles/cosmetic-banner.css');

    // No opacity: 0.22 double-darkening
    expect(chatTab).not.toContain('opacity: 0.22');
    expect(bannerCss).not.toContain('opacity: 0.22');
    expect(chatTab).toContain("$lib/styles/cosmetic-banner.css");

    // Consecutive grouped messages share continuous group banner + thread parent card banner
    expect(chatTab).toContain('displayMessageGroups');
    expect(chatTab).toContain('chat-message-group');
    expect(chatTab).toContain('thread-parent-card" class:has-comment-banner={!!threadAuthorBanner}');

    // Bosque de Cerejeiras Sob o Cosmos resolves cleanly
    const sakura = resolveEquippedCommentBannerVisual({ equipped_comment_banner_id: 'banner_sakura_noturna' });
    expect(sakura?.background).toBe(CURATED_BANNER_BACKGROUNDS['banner_sakura_noturna']);
  });

  it('integrates EmojiPicker and GifPicker in ChatTab.svelte alongside Anexar/Mencionar and parses GIF markdown', () => {
    const chatTab = readRepo('src/routes/scan/components/ChatTab.svelte');
    expect(chatTab).toContain("import EmojiPicker from '$lib/components/EmojiPicker.svelte'");
    expect(chatTab).toContain("import GifPicker, { type SelectedGif } from '$lib/components/GifPicker.svelte'");
    expect(chatTab).toContain('showComposerEmojiPicker');
    expect(chatTab).toContain('showComposerGifPicker');
    expect(chatTab).toContain('QUICK_REACTION_EMOJIS');
    expect(chatTab).toContain('chat-gif-attachment-card');
    expect(chatTab).toContain('handleChatFileUpload');
  });

  it('fixes the "typers" -> "typer" placeholder typo in ChatChannelsConfigTab.svelte', () => {
    const configTab = readRepo('src/routes/scan/components/ChatChannelsConfigTab.svelte');
    expect(configTab).toContain('placeholder="ex: avisos-typer"');
    expect(configTab).not.toContain('typers');
  });

  it('syncs scan_notifications and notifications body on editMessage without duplicates, email sends, or losing id/read_at/created_at', async () => {
    const db = await setupPGliteSchema();
    activeDb = db;

    const scanId = '10000000-0000-4000-8000-000000000001';
    const channelId = '10000000-0000-4000-8000-000000000002';
    const authorId = '10000000-0000-4000-8000-000000000003';
    const memberId = '10000000-0000-4000-8000-000000000004';
    const replyUserId = '10000000-0000-4000-8000-000000000005';
    const lateMentionId = '10000000-0000-4000-8000-000000000006';
    const msgId = '10000000-0000-4000-8000-000000000010';
    const replyTargetId = '10000000-0000-4000-8000-000000000009';

    await db.query(`INSERT INTO public.scans (id, name, slug) VALUES ($1, 'Scan Nox', 'scan-nox')`, [scanId]);
    await db.query(
      `INSERT INTO public.members (id, username, display_name) VALUES
        ($1, 'editor', 'Editor'),
        ($2, 'revisor', 'Revisor'),
        ($3, 'tradutor', 'Tradutor'),
        ($4, 'cleaner', 'Cleaner')`,
      [authorId, memberId, replyUserId, lateMentionId]
    );
    await db.query(
      `INSERT INTO public.scan_members (scan_id, user_id, role) VALUES
        ($1, $2, 'OWNER'),
        ($1, $3, 'MEMBER'),
        ($1, $4, 'MEMBER'),
        ($1, $5, 'MEMBER')`,
      [scanId, authorId, memberId, replyUserId, lateMentionId]
    );
    await db.query(
      `INSERT INTO public.scan_channels (id, scan_id, name, is_private) VALUES ($1, $2, 'geral', false)`,
      [channelId, scanId]
    );
    await db.query(
      `INSERT INTO public.scan_messages (id, scan_id, channel_id, user_id, content) VALUES
        ($1, $2, $3, $4, 'Alô @revisor typers precisam revisar')`,
      [msgId, scanId, channelId, authorId]
    );

    const deepLink = `/scan/scan-nox?tab=chat&channelId=${channelId}&messageId=${msgId}#msg-${msgId}`;

    // 1. Initial post dispatches mention + reply notifications
    await dispatchScanMentions({
      text: 'Alô @revisor typers precisam revisar',
      messageId: msgId,
      scanId,
      scanName: 'Scan Nox',
      channelId,
      channelName: 'geral',
      authorId,
      deepLink,
      contextType: 'CHAT'
    });

    await createScanNotification({
      recipientUserId: replyUserId,
      actorUserId: authorId,
      type: 'REPLY_CHAT',
      title: 'Respondeu sua mensagem em #geral',
      body: 'Alô @revisor typers precisam revisar',
      deepLink,
      scanId,
      dedupeKey: `reply:${replyTargetId}:${msgId}`,
      skipEmail: true
    });

    // Mark revisor's notification as read at a specific timestamp to verify preservation on edit
    const fixedReadAt = '2026-12-01T12:34:56.000Z';
    await db.query(
      `UPDATE public.scan_notifications SET is_read = true, read_at = $1 WHERE user_id = $2`,
      [fixedReadAt, memberId]
    );
    await db.query(
      `UPDATE public.notifications SET read_at = $1 WHERE user_id = $2`,
      [fixedReadAt, memberId]
    );

    const beforeScan = await db.query<any>(
      `SELECT id, user_id, body, is_read, read_at, created_at FROM public.scan_notifications ORDER BY user_id`
    );
    const beforeGlobal = await db.query<any>(
      `SELECT id, user_id, body, read_at, created_at FROM public.notifications ORDER BY user_id`
    );
    expect(beforeScan.rows).toHaveLength(2);
    expect(beforeGlobal.rows).toHaveLength(2);

    const emailsBeforeEdit = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.scan_email_outbox_ysql`);
    mocks.processPendingEmailOutbox.mockClear();

    // 2. Edit message ("typers" -> "typer") AND add a new mention (@cleaner) with isEdit: true
    await dispatchScanMentions({
      text: 'Alô @revisor @cleaner typer precisa revisar',
      messageId: msgId,
      scanId,
      scanName: 'Scan Nox',
      channelId,
      channelName: 'geral',
      authorId,
      deepLink,
      contextType: 'CHAT',
      isEdit: true,
      skipEmail: true
    });

    // Verify ZERO emails queued/sent on edit
    const emailsAfterEdit = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.scan_email_outbox_ysql`);
    expect(emailsAfterEdit.rows[0].cnt).toBe(emailsBeforeEdit.rows[0].cnt);
    expect(mocks.processPendingEmailOutbox).not.toHaveBeenCalled();

    // Verify existing notifications updated body and preserved id, read_at, is_read, created_at without duplicates
    const afterScan = await db.query<any>(
      `SELECT id, user_id, body, is_read, read_at, created_at FROM public.scan_notifications WHERE user_id IN ($1, $2) ORDER BY user_id`,
      [memberId, replyUserId]
    );
    const afterGlobal = await db.query<any>(
      `SELECT id, user_id, body, read_at, created_at FROM public.notifications WHERE user_id IN ($1, $2) ORDER BY user_id`,
      [memberId, replyUserId]
    );

    expect(afterScan.rows).toHaveLength(2);
    expect(afterGlobal.rows).toHaveLength(2);

    for (const row of afterScan.rows) {
      expect(row.body).toBe('Alô @revisor @cleaner typer precisa revisar');
      expect(row.body).not.toContain('typers');
      const prev = beforeScan.rows.find((r: any) => r.user_id === row.user_id)!;
      expect(row.id).toBe(prev.id);
      expect(row.is_read).toBe(prev.is_read);
      expect(new Date(row.created_at).toISOString()).toBe(new Date(prev.created_at).toISOString());
      expect(row.read_at ? new Date(row.read_at).toISOString() : null).toBe(
        prev.read_at ? new Date(prev.read_at).toISOString() : null
      );
    }

    for (const row of afterGlobal.rows) {
      expect(row.body).toBe('Alô @revisor @cleaner typer precisa revisar');
      expect(row.body).not.toContain('typers');
      const prev = beforeGlobal.rows.find((r: any) => r.user_id === row.user_id)!;
      expect(row.id).toBe(prev.id);
      expect(new Date(row.created_at).toISOString()).toBe(new Date(prev.created_at).toISOString());
      expect(row.read_at ? new Date(row.read_at).toISOString() : null).toBe(
        prev.read_at ? new Date(prev.read_at).toISOString() : null
      );
    }

    // Re-editing the exact same text does NOT duplicate notifications
    await dispatchScanMentions({
      text: 'Alô @revisor @cleaner typer precisa revisar',
      messageId: msgId,
      scanId,
      scanName: 'Scan Nox',
      channelId,
      channelName: 'geral',
      authorId,
      deepLink,
      contextType: 'CHAT',
      isEdit: true,
      skipEmail: true
    });
    const totalAfterReEdit = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.scan_notifications`);
    expect(totalAfterReEdit.rows[0].cnt).toBe(3); // memberId, replyUserId, lateMentionId (no duplicates)

    // 3. ACL revocation & deletion safety: channel becomes private and revokes replyUserId, then message is edited and deleted
    await db.query(
      `UPDATE public.scan_channels
       SET is_private = true, allowed_roles = ARRAY['OWNER'], allowed_user_ids = ARRAY[$2]::uuid[]
       WHERE id = $1`,
      [channelId, memberId]
    );

    await syncScanMessageNotificationPreviews({
      scanId,
      messageId: msgId,
      channelId,
      body: 'Segredo privado atualizado'
    });

    const aclScan = await db.query<{ user_id: string; body: string }>(
      `SELECT user_id, body FROM public.scan_notifications WHERE user_id IN ($1, $2)`,
      [memberId, replyUserId]
    );
    expect(aclScan.rows.find((r) => r.user_id === memberId)?.body).toBe('Segredo privado atualizado');
    expect(aclScan.rows.find((r) => r.user_id === replyUserId)?.body).toBe('Conteúdo indisponível (acesso restrito).');

    const aclGlobal = await db.query<{ user_id: string; body: string }>(
      `SELECT user_id, body FROM public.notifications WHERE user_id IN ($1, $2)`,
      [memberId, replyUserId]
    );
    expect(aclGlobal.rows.find((r) => r.user_id === memberId)?.body).toBe('Segredo privado atualizado');
    expect(aclGlobal.rows.find((r) => r.user_id === replyUserId)?.body).toBe('Conteúdo indisponível (acesso restrito).');

    // Message deletion masks snippet for all recipients
    await syncScanMessageNotificationPreviews({
      scanId,
      messageId: msgId,
      channelId,
      body: 'Mensagem removida',
      isDeleted: true
    });
    const delScan = await db.query<{ body: string }>(`SELECT body FROM public.scan_notifications`);
    expect(delScan.rows.every((r) => r.body === 'Mensagem removida')).toBe(true);
    const delGlobal = await db.query<{ body: string }>(`SELECT body FROM public.notifications`);
    expect(delGlobal.rows.every((r) => r.body === 'Mensagem removida')).toBe(true);
  });
});
