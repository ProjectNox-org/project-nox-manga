import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const holder = vi.hoisted(() => ({
  db: null as PGlite | null,
  storeImageImpl: null as null | ((_input: any, _userId: string, purpose: string) => Promise<any>),
  emailSendCalls: 0
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: async (sql: string, params: any[] = []) => {
    return holder.db!.query(sql, params);
  },
  withPostgresTransaction: async (_env: any, fn: (client: any) => Promise<any>) => {
    const db = holder.db!;
    await db.exec('BEGIN;');
    try {
      const res = await fn({ query: (s: string, p?: any[]) => db.query(s, p) });
      await db.exec('COMMIT;');
      return res;
    } catch (e) {
      await db.exec('ROLLBACK;');
      throw e;
    }
  },
  fetchFullWorkPageFromPostgres: async (slug: string) => ({
    work: {
      id: '30000000-0000-4000-8000-000000000001',
      slug,
      title: 'Solo Leveling',
      published: true,
      content_rating: 'ALL',
      views_total: 10,
      cover_id: null
    },
    chapters: [],
    tags: [],
    rating: { average: 4.5, count: 2, userRating: null }
  }),
  fetchWorkChaptersFromPostgres: async () => [],
  fetchWorkTagsFromPostgres: async () => []
}));

vi.mock('$lib/server/media', async () => {
  class RateLimitError extends Error {
    constructor(readonly retryAfter: number) {
      super('Telegram rate limit');
    }
  }
  return {
    RateLimitError,
    storeImage: vi.fn(async (input: any, userId: string, purpose: string) => {
      if (holder.storeImageImpl) return holder.storeImageImpl(input, userId, purpose);
      return {
        id: purpose === 'avatar' ? '40000000-0000-4000-8000-000000000011' : '40000000-0000-4000-8000-000000000022',
        mime: 'image/webp',
        width: 256,
        height: 256,
        bytes: 128
      };
    })
  };
});

vi.mock('$lib/server/email-service', () => ({
  isControlledFallbackEnabled: () => false,
  sendTransactionalEmail: vi.fn(async () => {
    holder.emailSendCalls += 1;
    return { ok: true };
  })
}));

vi.mock('$lib/server/ratings', () => ({
  getWorkRating: async () => ({ average: 4.5, count: 2, userRating: null })
}));

vi.mock('$lib/server/obra-cache', () => ({
  getObraAuxCache: () => null,
  setObraAuxCache: () => {},
  getOrFetchObraAux: async (_workId: string, fn: () => Promise<any>) => fn(),
  invalidateObraAuxCache: () => {}
}));

vi.mock('$lib/server/comment-rate-limit', () => ({
  checkCommentPostLimit: () => ({ allowed: true })
}));

vi.mock('$lib/server/immediate-outbox', () => ({
  canDispatchOutboxImmediately: () => false,
  scheduleImmediateOutboxTask: () => {}
}));

import { actions as meActions } from '../src/routes/me/+page.server';
import { load as obraLoad } from '../src/routes/obra/[slug]/+page.server';
import { POST as actionPost } from '../src/routes/api/action/+server';
import {
  DELETED_COMMENT_NOTIFICATION_PLACEHOLDER,
  notifyAdminsForModeration,
  notifyStaffForReport
} from '../src/lib/server/notifications';

const USER_A = '10000000-0000-4000-8000-000000000001';
const USER_B = '10000000-0000-4000-8000-000000000002';
const USER_C = '10000000-0000-4000-8000-000000000003';
const STAFF_USER = '10000000-0000-4000-8000-000000000004';
const MOD_USER = '10000000-0000-4000-8000-000000000005';
const ADMIN_USER = '10000000-0000-4000-8000-000000000006';
const WORK_ID = '30000000-0000-4000-8000-000000000001';
const CHAPTER_ID = '30000000-0000-4000-8000-000000000002';
const COMMENT_ID = '50000000-0000-4000-8000-000000000001';
const CHILD_COMMENT_ID = '50000000-0000-4000-8000-000000000002';

async function setupDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE auth_users_stub (id uuid PRIMARY KEY, email text);
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY, email text NOT NULL);

    CREATE TABLE public.members (
      id uuid PRIMARY KEY,
      username text NOT NULL,
      display_name text NOT NULL,
      bio text DEFAULT '',
      avatar_id uuid,
      banner_id uuid,
      avatar_frame_id text,
      avatar_crop jsonb,
      banner_crop jsonb,
      name_color text,
      age_status text DEFAULT 'ADULT',
      blur_nsfw boolean NOT NULL DEFAULT false,
      privacy_show_achievements boolean NOT NULL DEFAULT true,
      privacy_show_cosmetics boolean NOT NULL DEFAULT true,
      privacy_show_favorites boolean NOT NULL DEFAULT true,
      privacy_show_reading_history boolean NOT NULL DEFAULT true,
      privacy_show_scans boolean NOT NULL DEFAULT true,
      privacy_scan_mode text NOT NULL DEFAULT 'PRIMARY'
    );

    CREATE TABLE public.access_roles (
      user_id uuid PRIMARY KEY,
      role text NOT NULL,
      suspended boolean NOT NULL DEFAULT false
    );

    CREATE TABLE public.works (
      id uuid PRIMARY KEY,
      slug text NOT NULL,
      title text NOT NULL,
      published boolean NOT NULL DEFAULT true,
      views_total integer NOT NULL DEFAULT 0
    );

    CREATE TABLE public.chapters (
      id uuid PRIMARY KEY,
      work_id uuid NOT NULL,
      number numeric,
      display_number text,
      title text,
      views_total integer NOT NULL DEFAULT 0
    );

    CREATE TABLE public.comments (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      work_id uuid,
      chapter_id uuid,
      parent_id uuid,
      body text NOT NULL,
      removed boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.comment_mentions (
      comment_id uuid NOT NULL,
      mentioned_user_id uuid NOT NULL,
      PRIMARY KEY (comment_id, mentioned_user_id)
    );

    CREATE TABLE public.reports (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      reporter_id uuid,
      target_type text NOT NULL,
      work_id uuid,
      chapter_id uuid,
      comment_id uuid,
      target_user_id uuid,
      reason text NOT NULL,
      status text NOT NULL DEFAULT 'NOVO',
      deleted_at timestamptz DEFAULT NULL
    );

    CREATE TABLE public.notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      actor_user_id uuid,
      kind text,
      type text,
      title text,
      body text,
      href text,
      dedupe_key text,
      priority text DEFAULT 'NORMAL',
      scan_id uuid,
      context text,
      entity_type text,
      entity_id text,
      read_at timestamptz DEFAULT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (user_id, dedupe_key)
    );

    CREATE TABLE public.member_notification_preferences (
      user_id uuid PRIMARY KEY,
      email_new_chapters boolean DEFAULT false,
      email_mentions boolean DEFAULT true,
      email_replies boolean DEFAULT true,
      email_activity boolean DEFAULT true,
      inapp_new_chapters boolean DEFAULT true,
      inapp_mentions boolean DEFAULT true,
      inapp_replies boolean DEFAULT true,
      inapp_activity boolean DEFAULT true
    );

    CREATE TABLE public.scan_email_outbox_ysql (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scan_id uuid,
      recipient_user_id uuid,
      recipient_email text,
      subject text,
      html_body text,
      text_body text,
      priority text,
      idempotency_key text UNIQUE,
      event_type text,
      provider text,
      entity_type text,
      entity_id text,
      status text DEFAULT 'PENDING',
      attempts integer DEFAULT 0,
      worker_id text,
      lease_expires_at timestamptz,
      scheduled_at timestamptz DEFAULT now(),
      expires_at timestamptz,
      metadata jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.library (
      user_id uuid NOT NULL,
      work_id uuid NOT NULL,
      status text,
      favorite boolean DEFAULT false,
      following boolean DEFAULT true,
      PRIMARY KEY (user_id, work_id)
    );

    CREATE TABLE public.likes (
      user_id uuid NOT NULL,
      work_id uuid NOT NULL,
      PRIMARY KEY (user_id, work_id)
    );

    CREATE TABLE public.reading (
      user_id uuid NOT NULL,
      chapter_id uuid NOT NULL,
      page integer DEFAULT 1,
      completed_at timestamptz,
      updated_at timestamptz DEFAULT now(),
      PRIMARY KEY (user_id, chapter_id)
    );

    CREATE TABLE public.audit_log (
      id bigserial PRIMARY KEY,
      actor_id uuid,
      action text NOT NULL,
      target_id uuid,
      metadata jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE OR REPLACE FUNCTION public.work_metrics(p_work uuid)
    RETURNS TABLE (likes integer, readers integer)
    LANGUAGE sql AS $$ SELECT 0, 0; $$;
  `);

  await db.query(
    `INSERT INTO auth.users (id, email) VALUES
      ($1, 'alice@projectnox.org'),
      ($2, 'bob@projectnox.org'),
      ($3, 'carol@projectnox.org'),
      ($4, 'staff@projectnox.org'),
      ($5, 'mod@projectnox.org'),
      ($6, 'admin@projectnox.org');`,
    [USER_A, USER_B, USER_C, STAFF_USER, MOD_USER, ADMIN_USER]
  );

  await db.query(
    `INSERT INTO public.members (id, username, display_name, avatar_frame_id) VALUES
      ($1, 'alice', 'Alice', 'frame_gold'),
      ($2, 'bob', 'Bob', NULL),
      ($3, 'carol', 'Carol', NULL),
      ($4, 'staff_site', 'Staff', NULL),
      ($5, 'moderator', 'Mod', NULL),
      ($6, 'leader', 'Admin', NULL);`,
    [USER_A, USER_B, USER_C, STAFF_USER, MOD_USER, ADMIN_USER]
  );

  await db.query(
    `INSERT INTO public.access_roles (user_id, role, suspended) VALUES
      ($1, 'USER', false),
      ($2, 'STAFF_SITE', false),
      ($3, 'MODERATOR', false),
      ($4, 'ADMIN', false);`,
    [USER_A, STAFF_USER, MOD_USER, ADMIN_USER]
  );

  await db.query(
    `INSERT INTO public.works (id, slug, title, published, views_total) VALUES ($1, 'solo-leveling', 'Solo Leveling', true, 42);`,
    [WORK_ID]
  );
  await db.query(
    `INSERT INTO public.chapters (id, work_id, number, display_number, title, views_total) VALUES ($1, $2, 1, '1', 'Capítulo 1', 12);`,
    [CHAPTER_ID, WORK_ID]
  );

  holder.db = db;
  holder.storeImageImpl = null;
  holder.emailSendCalls = 0;
  return db;
}

describe('Wave 3C: Profile Save (N10), Privacy (N11), Staff Shortcuts (§09.3), Comment Edit Sync (N28) & Ticket Routing (§09)', () => {
  beforeEach(async () => {
    await setupDb();
  });

  it('N10: updateProfile includes action:"profile" on fail(), parallelizes avatar+banner storeImage, and returns frame_id', async () => {
    const badForm = new FormData();
    badForm.set('display_name', 'A');
    const badRes: any = await meActions.updateProfile({
      request: new Request('https://nox.invalid/me?/updateProfile', { method: 'POST', body: badForm }),
      locals: { user: { id: USER_A } },
      platform: {}
    } as any);
    expect(badRes.status).toBe(400);
    expect(badRes.data).toMatchObject({
      action: 'profile',
      message: expect.stringContaining('entre 2 e 50')
    });

    const events: string[] = [];
    holder.storeImageImpl = async (_input, _uid, purpose) => {
      events.push(`start:${purpose}`);
      await new Promise((r) => setTimeout(r, 10));
      events.push(`end:${purpose}`);
      return { id: purpose === 'avatar' ? '40000000-0000-4000-8000-000000000011' : '40000000-0000-4000-8000-000000000022' };
    };

    const goodForm = new FormData();
    goodForm.set('display_name', 'Alice Nova');
    goodForm.set('bio', 'Leitora assídua');
    goodForm.set('avatar_file', new File([new Uint8Array([1, 2, 3])], 'avatar.gif', { type: 'image/gif' }));
    goodForm.set('banner_file', new File([new Uint8Array([4, 5, 6])], 'banner.gif', { type: 'image/gif' }));
    goodForm.set('avatar_crop', JSON.stringify({ x: 40, y: 20, zoom: 1.2 }));

    const okRes: any = await meActions.updateProfile({
      request: new Request('https://nox.invalid/me?/updateProfile', { method: 'POST', body: goodForm }),
      locals: { user: { id: USER_A } },
      platform: {}
    } as any);

    // Both uploads must start before either resolves (parallel execution).
    expect(events.slice(0, 2)).toEqual(['start:avatar', 'start:banner']);
    expect(okRes.success).toBe(true);
    expect(okRes.action).toBe('profile');
    expect(okRes.member.frame_id).toBe('frame_gold');
    expect(okRes.member.avatar_frame_id).toBe('frame_gold');
    expect(okRes.member.avatar_id).toBe('40000000-0000-4000-8000-000000000011');
    expect(okRes.member.banner_id).toBe('40000000-0000-4000-8000-000000000022');

    // Payload error propagates with action:'profile' and leaves DB untouched.
    holder.storeImageImpl = async () => {
      throw { status: 413, body: { message: 'Imagem acima do limite permitido.' } };
    };
    const failUploadForm = new FormData();
    failUploadForm.set('display_name', 'Should Not Save');
    failUploadForm.set('banner_file', new File([new Uint8Array([9, 9])], 'huge.gif', { type: 'image/gif' }));
    const failUploadRes: any = await meActions.updateProfile({
      request: new Request('https://nox.invalid/me?/updateProfile', { method: 'POST', body: failUploadForm }),
      locals: { user: { id: USER_A } },
      platform: {}
    } as any);
    expect(failUploadRes.status).toBe(413);
    expect(failUploadRes.data).toMatchObject({
      action: 'profile',
      message: expect.stringContaining('Banner: Imagem acima do limite permitido.')
    });
    const memberRow = await holder.db!.query<{ display_name: string }>(
      `SELECT display_name FROM public.members WHERE id = $1;`,
      [USER_A]
    );
    expect(memberRow.rows[0].display_name).toBe('Alice Nova');
  });

  it('N11: privacy toggles persist in PG18 and AccountSettings keeps reset:false + $effect sync', async () => {
    const form = new FormData();
    form.set('privacy_show_achievements', 'on');
    form.set('privacy_show_scans', 'on');
    form.set('privacy_scan_mode', 'ALL');
    // privacy_show_cosmetics, privacy_show_favorites, privacy_show_reading_history omitted -> false

    const res: any = await meActions.updateSettings({
      request: new Request('https://nox.invalid/me?/updateSettings', { method: 'POST', body: form }),
      locals: { user: { id: USER_A } },
      platform: {}
    } as any);
    expect(res).toMatchObject({
      success: true,
      action: 'settings',
      settings: {
        blur_nsfw: false,
        privacy_show_achievements: true,
        privacy_show_cosmetics: false,
        privacy_show_favorites: false,
        privacy_show_reading_history: false,
        privacy_show_scans: true,
        privacy_scan_mode: 'ALL'
      }
    });

    const row = (await holder.db!.query(
      `SELECT blur_nsfw, privacy_show_achievements, privacy_show_cosmetics, privacy_show_favorites,
              privacy_show_reading_history, privacy_show_scans, privacy_scan_mode
       FROM public.members WHERE id = $1;`,
      [USER_A]
    )).rows[0];
    expect(row).toEqual({
      blur_nsfw: false,
      privacy_show_achievements: true,
      privacy_show_cosmetics: false,
      privacy_show_favorites: false,
      privacy_show_reading_history: false,
      privacy_show_scans: true,
      privacy_scan_mode: 'ALL'
    });

    const svelteSource = readFileSync(new URL('../src/lib/components/AccountSettings.svelte', import.meta.url), 'utf8');
    expect(svelteSource).toContain("reset: name !== 'settings'");
    expect(svelteSource).toContain('bind:checked={privacyShowAchievements}');
    expect(svelteSource).toContain('member.privacy_show_achievements ?? true');
  });

  it('§09.3: /obra/[slug] returns null staffTools for anon/USER and role-scoped open ticket counts for staff', async () => {
    await holder.db!.query(
      `INSERT INTO public.comments (id, user_id, work_id, body) VALUES ($1, $2, $3, 'Comentário reportado');`,
      [COMMENT_ID, USER_A, WORK_ID]
    );
    await holder.db!.query(
      `INSERT INTO public.reports (reporter_id, target_type, work_id, chapter_id, comment_id, reason, status) VALUES
        ($1, 'WORK', $2, NULL, NULL, 'Capa quebrada', 'NOVO'),
        ($1, 'CHAPTER', NULL, $3, NULL, 'Página faltando', 'EM_ANALISE'),
        ($1, 'CHAPTER', NULL, $3, NULL, 'Resolvido antes', 'RESOLVIDO'),
        ($1, 'COMMENT', NULL, NULL, $4, 'Spam', 'NOVO');`,
      [USER_A, WORK_ID, CHAPTER_ID, COMMENT_ID]
    );

    const anonData: any = await obraLoad({
      locals: { user: null, role: null },
      params: { slug: 'solo-leveling' },
      url: new URL('https://nox.invalid/obra/solo-leveling'),
      platform: {}
    });
    expect(anonData.staffTools).toBeNull();

    const readerData: any = await obraLoad({
      locals: { user: { id: USER_A }, role: 'USER' },
      params: { slug: 'solo-leveling' },
      url: new URL('https://nox.invalid/obra/solo-leveling'),
      platform: {}
    });
    expect(readerData.staffTools).toBeNull();

    // STAFF_SITE sees ONLY the 2 open technical tickets (NEVER moderation tickets).
    const staffData: any = await obraLoad({
      locals: { user: { id: STAFF_USER }, role: 'STAFF_SITE' },
      params: { slug: 'solo-leveling' },
      url: new URL('https://nox.invalid/obra/solo-leveling'),
      platform: {}
    });
    expect(staffData.staffTools).toMatchObject({
      editHref: '/admin/obras/solo-leveling',
      openTicketCount: 2,
      technicalTicketCount: 2,
      moderationTicketCount: 0
    });
    expect(staffData.staffTools.ticketsHref).toContain('/admin/tickets?tab=relatorios');

    // MODERATOR and ADMIN see technical + moderation open tickets (2 + 1 = 3).
    const modData: any = await obraLoad({
      locals: { user: { id: MOD_USER }, role: 'MODERATOR' },
      params: { slug: 'solo-leveling' },
      url: new URL('https://nox.invalid/obra/solo-leveling'),
      platform: {}
    });
    expect(modData.staffTools.openTicketCount).toBe(3);
    expect(modData.staffTools.moderationTicketCount).toBe(1);

    const adminData: any = await obraLoad({
      locals: { user: { id: ADMIN_USER }, role: 'ADMIN' },
      params: { slug: 'solo-leveling' },
      url: new URL('https://nox.invalid/obra/solo-leveling'),
      platform: {}
    });
    expect(adminData.staffTools.openTicketCount).toBe(3);
  });

  it('N28: comment_edit syncs existing MENTION/REPLY_COMMENT body preserving id/read_at/created_at with zero duplicates or emails, and comment_delete redacts snippet', async () => {
    await holder.db!.query(
      `INSERT INTO public.comments (id, user_id, work_id, body) VALUES
        ($1, $2, $4, 'Texto original com @bob'),
        ($3, $5, $4, 'Resposta filha');`,
      [COMMENT_ID, USER_A, CHILD_COMMENT_ID, WORK_ID, USER_B]
    );
    await holder.db!.query(
      `UPDATE public.comments SET parent_id = $1 WHERE id = $2;`,
      [COMMENT_ID, CHILD_COMMENT_ID]
    );

    const mentionNotifId = '60000000-0000-4000-8000-000000000001';
    const replyNotifId = '60000000-0000-4000-8000-000000000002';
    const childNotifId = '60000000-0000-4000-8000-000000000003';
    const readAtIso = '2026-12-01T10:00:00.000Z';
    const createdAtIso = '2026-12-01T09:00:00.000Z';

    await holder.db!.query(
      `INSERT INTO public.notifications (id, user_id, actor_user_id, kind, type, title, body, href, dedupe_key, entity_type, entity_id, read_at, created_at) VALUES
        ($1, $2, $3, 'mention', 'MENTION', 'Alice mencionou você', 'Texto original com @bob', '/obra/solo-leveling', $4, 'COMMENT', $5, $6::timestamptz, $7::timestamptz),
        ($8, $9, $3, 'reply_comment', 'REPLY_COMMENT', 'Alice respondeu', 'Texto original com @bob', '/obra/solo-leveling', $10, 'COMMENT', $5, NULL, $7::timestamptz),
        ($11, $3, $2, 'reply_comment', 'REPLY_COMMENT', 'Bob respondeu', 'Resposta filha', '/obra/solo-leveling', $12, 'COMMENT', $13, NULL, $7::timestamptz);`,
      [
        mentionNotifId, USER_B, USER_A, `mention:comment:${COMMENT_ID}:${USER_B}`, COMMENT_ID, readAtIso, createdAtIso,
        replyNotifId, USER_C, `comm_reply:parent:${COMMENT_ID}`,
        childNotifId, `comm_reply:${COMMENT_ID}:${CHILD_COMMENT_ID}`, CHILD_COMMENT_ID
      ]
    );

    const editRes = await actionPost({
      request: new Request('https://nox.invalid/api/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: 'member',
          action: 'comment_edit',
          data: {
            id: COMMENT_ID,
            work_id: WORK_ID,
            body: 'Texto editado para @bob sem spoiler ||segredo||'
          }
        })
      }),
      locals: { user: { id: USER_A }, role: 'USER', sessionCache: { profile: { display_name: 'Alice', username: 'alice' } } },
      platform: {}
    } as any);
    expect(editRes.status).toBe(200);

    const afterEdit = await holder.db!.query<any>(
      `SELECT id, type, body, read_at, created_at FROM public.notifications WHERE entity_id = $1 ORDER BY id;`,
      [COMMENT_ID]
    );
    expect(afterEdit.rows).toHaveLength(2);
    expect(afterEdit.rows[0].id).toBe(mentionNotifId);
    expect(afterEdit.rows[0].body).toBe('Texto editado para @bob sem spoiler [spoiler oculto]');
    expect(new Date(afterEdit.rows[0].read_at).toISOString()).toBe(readAtIso);
    expect(new Date(afterEdit.rows[0].created_at).toISOString()).toBe(createdAtIso);
    expect(afterEdit.rows[1].id).toBe(replyNotifId);
    expect(afterEdit.rows[1].body).toBe('Texto editado para @bob sem spoiler [spoiler oculto]');
    expect(afterEdit.rows[1].read_at).toBeNull();

    const outboxCount = await holder.db!.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.scan_email_outbox_ysql;`);
    expect(outboxCount.rows[0].cnt).toBe(0);
    expect(holder.emailSendCalls).toBe(0);

    // Deleting parent cascades to child comment and redacts notifications for both.
    const delRes = await actionPost({
      request: new Request('https://nox.invalid/api/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: 'member',
          action: 'comment_delete',
          data: { id: COMMENT_ID }
        })
      }),
      locals: { user: { id: USER_A }, role: 'USER' },
      platform: {}
    } as any);
    expect(delRes.status).toBe(200);

    const afterDelete = await holder.db!.query(
      `SELECT id, body FROM public.notifications WHERE entity_id = ANY($1::text[]) ORDER BY id;`,
      [[COMMENT_ID, CHILD_COMMENT_ID]]
    );
    expect(afterDelete.rows.map((r: any) => r.body)).toEqual([
      DELETED_COMMENT_NOTIFICATION_PLACEHOLDER,
      DELETED_COMMENT_NOTIFICATION_PLACEHOLDER,
      DELETED_COMMENT_NOTIFICATION_PLACEHOLDER
    ]);
  });

  it('§09.1–09.2: technical tickets notify STAFF_SITE+MODERATOR+ADMIN; moderation tickets exclude STAFF_SITE', async () => {
    await notifyStaffForReport({
      reason: 'Página corrompida',
      targetTitle: 'Solo Leveling — Cap. 1',
      targetType: 'CHAPTER',
      reportId: '70000000-0000-4000-8000-000000000001'
    });

    const techRecipients = await holder.db!.query(
      `SELECT user_id, type FROM public.notifications WHERE type = 'TICKET_REPORT' ORDER BY user_id;`
    );
    expect(techRecipients.rows.map((r: any) => r.user_id).sort()).toEqual([STAFF_USER, MOD_USER, ADMIN_USER].sort());

    await notifyAdminsForModeration({
      reason: 'Ofensa',
      targetType: 'COMMENT',
      reportId: '70000000-0000-4000-8000-000000000002',
      commentSnippet: 'comentário ofensivo'
    });

    const modRecipients = await holder.db!.query(
      `SELECT user_id, type FROM public.notifications WHERE type = 'TICKET_MODERATION' ORDER BY user_id;`
    );
    expect(modRecipients.rows.map((r: any) => r.user_id).sort()).toEqual([MOD_USER, ADMIN_USER].sort());
    expect(modRecipients.rows.some((r: any) => r.user_id === STAFF_USER)).toBe(false);

    const outboxTypes = await holder.db!.query(
      `SELECT recipient_user_id, event_type FROM public.scan_email_outbox_ysql ORDER BY created_at;`
    );
    expect(outboxTypes.rows.filter((r: any) => r.event_type === 'TICKET_REPORT')).toHaveLength(3);
    expect(outboxTypes.rows.filter((r: any) => r.event_type === 'TICKET_MODERATION')).toHaveLength(2);
    expect(
      outboxTypes.rows.some((r: any) => r.event_type === 'TICKET_MODERATION' && r.recipient_user_id === STAFF_USER)
    ).toBe(false);
  });
});
