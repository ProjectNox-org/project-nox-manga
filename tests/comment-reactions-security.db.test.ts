// Real PostgreSQL 18 integration & security test suite for Wave 3A/3B:
// - #34 comment_reactions grants, RLS, IDOR (unpublished/removed), rate limit & 10-emoji cap
// - #51 scan_notifications clear_scan_notifications_ysql RPC, membership & RLS
// - #50 scan_mural_post_versions immutability, privileges & leadership-only RLS
// - #40 personal notifications bulk cleanup (delete, clearRead, clearUnread, clearAll)
//
// Gated like the other *.db.test.ts suites:
//   COMMENT_REACTIONS_TEST_DATABASE_URL=postgres://... npx vitest run tests/comment-reactions-security.db.test.ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DATABASE_URL =
  process.env.COMMENT_REACTIONS_TEST_DATABASE_URL ||
  process.env.EMAIL_CHANGE_TEST_DATABASE_URL ||
  '';
const suite = DATABASE_URL ? describe : describe.skip;
const env = DATABASE_URL ? { HYPERDRIVE: { connectionString: DATABASE_URL } } : undefined;
const platform = { env };

const migration = (name: string) =>
  fileURLToPath(new URL(`../supabase/migrations/${name}`, import.meta.url));

const MIGRATIONS = [
  migration('20261207201000_comment_reactions.sql'),
  migration('20261208100000_comment_reactions_security_hardening.sql'),
  migration('20261208101000_scan_notifications_personal_cleanup.sql'),
  migration('20261208102000_scan_mural_edits_and_versions.sql')
];

const U_OWNER = '11111111-1111-4111-8111-111111111111';
const U_MEMBER = '22222222-2222-4222-8222-222222222222';
const U_OUTSIDER = '33333333-3333-4333-8333-333333333333';
const U_HIDDEN = '44444444-4444-4444-8444-444444444444';
const U_SUSPENDED = '55555555-5555-4555-8555-555555555555';
const U_STAFF = '66666666-6666-4666-8666-666666666666';

const W_PUB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const W_UNPUB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C_PUB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const C_UNPUB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const C_REMOVED = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const S1 = '99999999-9999-4999-8999-999999999991';
const S2 = '99999999-9999-4999-8999-999999999992';
const P1 = '88888888-8888-4888-8888-888888888881';

let reactionsRoute: typeof import('../src/routes/api/comments/reactions/+server');
let scanClearRoute: typeof import('../src/routes/api/scan/notifications/clear/+server');
let notifPage: typeof import('../src/routes/notificacoes/+page.server');

const reactionEvent = ({
  method = 'POST',
  body,
  search = '',
  userId,
  role = 'USER',
  suspended = false,
  ip = '198.51.100.10'
}: {
  method?: 'GET' | 'POST';
  body?: unknown;
  search?: string;
  userId?: string | null;
  role?: string;
  suspended?: boolean;
  ip?: string;
}) => ({
  request: new Request(`https://nox.example/api/comments/reactions${search}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': ip
    },
    ...(method === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {})
  }),
  url: new URL(`https://nox.example/api/comments/reactions${search}`),
  locals: userId ? { user: { id: userId }, role, suspended } : { user: null },
  platform,
  getClientAddress: () => ip
});

const scanClearEvent = ({
  body,
  userId
}: {
  body: unknown;
  userId?: string | null;
}) => ({
  request: new Request('https://nox.example/api/scan/notifications/clear', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }),
  locals: userId ? { user: { id: userId } } : { user: null },
  platform
});

suite('Wave 3A/3B security & integration suite against real PG18', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    reactionsRoute = await import('../src/routes/api/comments/reactions/+server');
    scanClearRoute = await import('../src/routes/api/scan/notifications/clear/+server');
    notifPage = await import('../src/routes/notificacoes/+page.server');

    pool = new pg.Pool({ connectionString: DATABASE_URL });

    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_app') THEN CREATE ROLE nox_app NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_importer') THEN CREATE ROLE nox_importer NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_readonly') THEN CREATE ROLE nox_readonly NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_worker') THEN CREATE ROLE nox_worker NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nox_outsider') THEN CREATE ROLE nox_outsider NOLOGIN; END IF;
      END $$;

      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;

      GRANT USAGE ON SCHEMA public, auth TO anon, authenticated, nox_app, nox_importer, nox_readonly, nox_worker, nox_outsider;
      GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated;

      CREATE TABLE IF NOT EXISTS public.members (
        id uuid PRIMARY KEY,
        username text NOT NULL,
        display_name text,
        avatar_id text,
        avatar_crop jsonb,
        avatar_frame_id text,
        name_color text
      );

      CREATE TABLE IF NOT EXISTS public.access_roles (
        user_id uuid PRIMARY KEY REFERENCES public.members(id) ON DELETE CASCADE,
        role text NOT NULL DEFAULT 'USER',
        suspended boolean NOT NULL DEFAULT false
      );

      CREATE TABLE IF NOT EXISTS public.works (
        id uuid PRIMARY KEY,
        title text NOT NULL,
        published boolean NOT NULL DEFAULT true
      );

      CREATE TABLE IF NOT EXISTS public.comments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        work_id uuid REFERENCES public.works(id) ON DELETE CASCADE,
        user_id uuid REFERENCES public.members(id) ON DELETE CASCADE,
        removed boolean NOT NULL DEFAULT false,
        deleted boolean NOT NULL DEFAULT false
      );

      CREATE TABLE IF NOT EXISTS public.comment_likes (
        comment_id uuid NOT NULL REFERENCES public.comments(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
        PRIMARY KEY (comment_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS public.scans (
        id uuid PRIMARY KEY,
        name text NOT NULL
      );

      CREATE TABLE IF NOT EXISTS public.scan_members (
        scan_id uuid NOT NULL REFERENCES public.scans(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
        role text NOT NULL DEFAULT 'MEMBER',
        hidden_by_admin boolean NOT NULL DEFAULT false,
        PRIMARY KEY (scan_id, user_id)
      );

      CREATE TABLE IF NOT EXISTS public.scan_notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scan_id uuid NOT NULL REFERENCES public.scans(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
        type text NOT NULL,
        title text NOT NULL,
        body text NOT NULL,
        deep_link text,
        is_read boolean NOT NULL DEFAULT false,
        read_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS public.scan_mural_posts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scan_id uuid NOT NULL REFERENCES public.scans(id) ON DELETE CASCADE,
        author_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
        title text NOT NULL,
        content text NOT NULL,
        post_type text NOT NULL DEFAULT 'GERAL',
        is_pinned boolean NOT NULL DEFAULT false,
        pinned_at timestamptz,
        pinned_by uuid REFERENCES public.members(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS public.notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
        actor_user_id uuid REFERENCES public.members(id) ON DELETE SET NULL,
        kind text NOT NULL DEFAULT 'system',
        type text NOT NULL DEFAULT 'SYSTEM',
        title text,
        body text NOT NULL DEFAULT '',
        href text NOT NULL DEFAULT '/',
        dedupe_key text NOT NULL,
        priority text NOT NULL DEFAULT 'NORMAL',
        scan_id uuid,
        context text,
        entity_type text,
        entity_id text,
        read_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (user_id, dedupe_key)
      );

      GRANT SELECT ON public.comments, public.scan_members, public.access_roles TO authenticated;
      GRANT SELECT, UPDATE ON public.scan_notifications TO authenticated;
    `);

    for (const file of MIGRATIONS) {
      await pool.query(readFileSync(file, 'utf8'));
    }

    await pool.query(
      `INSERT INTO public.members (id, username, display_name) VALUES
         ($1, 'owner', 'Owner'),
         ($2, 'member', 'Member'),
         ($3, 'outsider', 'Outsider'),
         ($4, 'hidden', 'Hidden'),
         ($5, 'suspended', 'Suspended'),
         ($6, 'staff', 'Staff')
       ON CONFLICT (id) DO NOTHING`,
      [U_OWNER, U_MEMBER, U_OUTSIDER, U_HIDDEN, U_SUSPENDED, U_STAFF]
    );

    await pool.query(
      `INSERT INTO public.access_roles (user_id, role, suspended) VALUES
         ($1, 'USER', false),
         ($2, 'USER', false),
         ($3, 'USER', false),
         ($4, 'USER', false),
         ($5, 'USER', true),
         ($6, 'STAFF_SITE', false)
       ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, suspended = EXCLUDED.suspended`,
      [U_OWNER, U_MEMBER, U_OUTSIDER, U_HIDDEN, U_SUSPENDED, U_STAFF]
    );

    await pool.query(
      `INSERT INTO public.works (id, title, published) VALUES
         ($1, 'Published Work', true),
         ($2, 'Unpublished Draft', false)
       ON CONFLICT (id) DO NOTHING`,
      [W_PUB, W_UNPUB]
    );

    await pool.query(
      `INSERT INTO public.comments (id, work_id, user_id, removed, deleted) VALUES
         ($1, $3, $5, false, false),
         ($2, $4, $5, false, false),
         ($6, $3, $5, true, false)
       ON CONFLICT (id) DO NOTHING`,
      [C_PUB, C_UNPUB, W_PUB, W_UNPUB, U_OWNER, C_REMOVED]
    );

    await pool.query(
      `INSERT INTO public.scans (id, name) VALUES ($1, 'Scan One'), ($2, 'Scan Two') ON CONFLICT (id) DO NOTHING`,
      [S1, S2]
    );
    await pool.query(
      `INSERT INTO public.scan_members (scan_id, user_id, role, hidden_by_admin) VALUES
         ($1, $3, 'OWNER', false),
         ($1, $4, 'MEMBER', false),
         ($1, $5, 'MEMBER', true),
         ($2, $3, 'ADMIN', false)
       ON CONFLICT (scan_id, user_id) DO NOTHING`,
      [S1, S2, U_OWNER, U_MEMBER, U_HIDDEN]
    );
    await pool.query(
      `INSERT INTO public.scan_mural_posts (id, scan_id, author_id, title, content, post_type)
       VALUES ($1, $2, $3, 'Post 1', 'Body 1', 'GERAL')
       ON CONFLICT (id) DO NOTHING`,
      [P1, S1, U_OWNER]
    );
  });

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM public.comment_reactions');
    await pool.query('DELETE FROM public.comment_likes');
    await pool.query('DELETE FROM public.scan_notifications');
    await pool.query('DELETE FROM public.scan_mural_post_versions');
    await pool.query('DELETE FROM public.notifications');
  });

  describe('#34 comment_reactions grants, RLS, IDOR, emoji cap & rate limit', () => {
    it('enforces least-privilege table grants on public.comment_reactions (no UPDATE for nox_app, zero access for nox_importer/PUBLIC)', async () => {
      const priv = (await pool.query(`
        SELECT
          has_table_privilege('nox_app', 'public.comment_reactions', 'SELECT') AS app_sel,
          has_table_privilege('nox_app', 'public.comment_reactions', 'INSERT') AS app_ins,
          has_table_privilege('nox_app', 'public.comment_reactions', 'UPDATE') AS app_upd,
          has_table_privilege('nox_app', 'public.comment_reactions', 'DELETE') AS app_del,
          has_table_privilege('nox_importer', 'public.comment_reactions', 'SELECT') AS imp_sel,
          has_table_privilege('nox_importer', 'public.comment_reactions', 'INSERT') AS imp_ins,
          has_table_privilege('nox_readonly', 'public.comment_reactions', 'SELECT') AS ro_sel,
          has_table_privilege('nox_readonly', 'public.comment_reactions', 'INSERT') AS ro_ins,
          has_table_privilege('nox_worker', 'public.comment_reactions', 'SELECT') AS wk_sel,
          has_table_privilege('nox_outsider', 'public.comment_reactions', 'SELECT') AS out_sel
      `)).rows[0];

      expect(priv).toEqual({
        app_sel: true,
        app_ins: true,
        app_upd: false,
        app_del: true,
        imp_sel: false,
        imp_ins: false,
        ro_sel: true,
        ro_ins: false,
        wk_sel: true,
        out_sel: false
      });

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE authenticated');
        await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [U_MEMBER]);
        await expect(
          client.query(`INSERT INTO public.comment_reactions (comment_id, user_id, emoji) VALUES ($1, $2, '🔥')`, [C_PUB, U_OUTSIDER])
        ).rejects.toThrow(/row-level security policy/);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    });

    it('rejects unauthenticated, suspended, invalid emojis, removed comments, and IDOR on unpublished works', async () => {
      await expect(
        reactionsRoute.POST(reactionEvent({ body: { commentId: C_PUB, emoji: '🔥' }, userId: null }) as any)
      ).rejects.toMatchObject({ status: 401 });

      await expect(
        reactionsRoute.POST(reactionEvent({ body: { commentId: C_PUB, emoji: '🔥' }, userId: U_SUSPENDED, ip: '198.51.100.11' }) as any)
      ).rejects.toMatchObject({ status: 403 });

      await expect(
        reactionsRoute.POST(reactionEvent({ body: { commentId: C_PUB, emoji: '<script>' }, userId: U_MEMBER, ip: '198.51.100.12' }) as any)
      ).rejects.toMatchObject({ status: 400 });

      await expect(
        reactionsRoute.POST(reactionEvent({ body: { commentId: C_REMOVED, emoji: '🔥' }, userId: U_MEMBER, ip: '198.51.100.12' }) as any)
      ).rejects.toMatchObject({ status: 404 });

      // Regular user cannot react to or read reactions on unpublished work
      await expect(
        reactionsRoute.POST(reactionEvent({ body: { commentId: C_UNPUB, emoji: '🔥' }, userId: U_MEMBER, ip: '198.51.100.12' }) as any)
      ).rejects.toMatchObject({ status: 404 });

      // Staff can react to unpublished work, while non-staff GET still hides it
      const staffPost = await reactionsRoute.POST(
        reactionEvent({ body: { commentId: C_UNPUB, emoji: '🔥' }, userId: U_STAFF, role: 'STAFF_SITE', ip: '198.51.100.13' }) as any
      );
      expect(staffPost.status).toBe(200);

      const userGet = await reactionsRoute.GET(
        reactionEvent({ method: 'GET', search: `?ids=${C_UNPUB}`, userId: U_MEMBER, ip: '198.51.100.12' }) as any
      );
      const userGetJson = await userGet.json();
      expect(userGetJson.reactionsByComment[C_UNPUB].totalCount).toBe(0);

      const staffGet = await reactionsRoute.GET(
        reactionEvent({ method: 'GET', search: `?ids=${C_UNPUB}`, userId: U_STAFF, role: 'STAFF_SITE', ip: '198.51.100.13' }) as any
      );
      const staffGetJson = await staffGet.json();
      expect(staffGetJson.reactionsByComment[C_UNPUB].totalCount).toBe(1);
    });

    it('enforces max 10 distinct emojis per user per comment and normalizes U+2764 to ❤️', async () => {
      const emojis = ['\u2764', '😂', '😮', '😢', '😡', '🔥', '👍', '🎉', '👀', '💯'];
      for (const emoji of emojis) {
        const res = await reactionsRoute.POST(
          reactionEvent({ body: { commentId: C_PUB, emoji, mode: 'add' }, userId: U_MEMBER, ip: '198.51.100.20' }) as any
        );
        expect(res.status).toBe(200);
      }

      // 11th distinct emoji must be rejected with 400
      await expect(
        reactionsRoute.POST(
          reactionEvent({ body: { commentId: C_PUB, emoji: '🚀', mode: 'add' }, userId: U_MEMBER, ip: '198.51.100.20' }) as any
        )
      ).rejects.toMatchObject({ status: 400 });

      // Adding bare U+2764 synced legacy comment_likes as ❤️
      const likes = await pool.query(`SELECT count(*)::int AS c FROM public.comment_likes WHERE comment_id = $1 AND user_id = $2`, [C_PUB, U_MEMBER]);
      expect(likes.rows[0].c).toBe(1);

      // Toggling off an existing emoji still works even when at cap 10
      const toggleOff = await reactionsRoute.POST(
        reactionEvent({ body: { commentId: C_PUB, emoji: '🔥', mode: 'toggle' }, userId: U_MEMBER, ip: '198.51.100.20' }) as any
      );
      const body = await toggleOff.json();
      expect(body.reacted).toBe(false);
      expect(body.totalCount).toBe(9);
    });

    it('enforces 30-request / 30s rate limit per user+ip with HTTP 429', async () => {
      for (let i = 0; i < 30; i++) {
        const res = await reactionsRoute.POST(
          reactionEvent({ body: { commentId: C_PUB, emoji: '🔥', mode: 'add' }, userId: U_OUTSIDER, ip: '198.51.100.77' }) as any
        );
        expect(res.status).toBe(200);
      }
      await expect(
        reactionsRoute.POST(
          reactionEvent({ body: { commentId: C_PUB, emoji: '🔥', mode: 'add' }, userId: U_OUTSIDER, ip: '198.51.100.77' }) as any
        )
      ).rejects.toMatchObject({ status: 429 });
    });
  });

  describe('#51 scan_notifications clear_scan_notifications_ysql & personal cleanup', () => {
    it('locks down RPC execute privileges and rejects non-members / hidden members with 403', async () => {
      const fnPriv = (await pool.query(`
        SELECT
          has_function_privilege('nox_outsider', 'public.clear_scan_notifications_ysql(uuid,uuid,text,uuid)', 'EXECUTE') AS outsider_exec,
          has_function_privilege('nox_app', 'public.clear_scan_notifications_ysql(uuid,uuid,text,uuid)', 'EXECUTE') AS app_exec,
          has_function_privilege('authenticated', 'public.clear_scan_notifications_ysql(uuid,uuid,text,uuid)', 'EXECUTE') AS auth_exec
      `)).rows[0];
      expect(fnPriv).toEqual({ outsider_exec: false, app_exec: true, auth_exec: true });

      const unauthRes = await scanClearRoute.POST(scanClearEvent({ body: { scanId: S1, mode: 'all' }, userId: null }) as any);
      expect(unauthRes.status).toBe(401);

      const outsiderRes = await scanClearRoute.POST(scanClearEvent({ body: { scanId: S1, mode: 'all' }, userId: U_OUTSIDER }) as any);
      expect(outsiderRes.status).toBe(403);

      const hiddenRes = await scanClearRoute.POST(scanClearEvent({ body: { scanId: S1, mode: 'all' }, userId: U_HIDDEN }) as any);
      expect(hiddenRes.status).toBe(403);

      const badModeRes = await scanClearRoute.POST(scanClearEvent({ body: { scanId: S1, mode: 'drop_all' }, userId: U_OWNER }) as any);
      expect(badModeRes.status).toBe(400);
    });

    it('clears only caller personal rows for one, read, unread, and all modes without touching other users or scans', async () => {
      const inserted = await pool.query<{ id: string }>(
        `INSERT INTO public.scan_notifications (scan_id, user_id, type, title, body, is_read) VALUES
           ($1, $3, 'MENTION', 'Owner Read 1', 'b', true),
           ($1, $3, 'MENTION', 'Owner Unread 1', 'b', false),
           ($1, $3, 'MENTION', 'Owner Unread 2', 'b', false),
           ($1, $4, 'MENTION', 'Member Unread', 'b', false),
           ($2, $3, 'MENTION', 'Other Scan Unread', 'b', false)
         RETURNING id`,
        [S1, S2, U_OWNER, U_MEMBER]
      );
      const ownerUnreadId = inserted.rows[1].id;

      // mode: 'read' -> removes only Owner's read row in S1
      const readRes = await scanClearRoute.POST(scanClearEvent({ body: { scanId: S1, mode: 'read' }, userId: U_OWNER }) as any);
      expect(readRes.status).toBe(200);
      expect(await readRes.json()).toMatchObject({ ok: true, mode: 'read', deletedCount: 1, unreadCount: 2 });

      // mode: 'one' -> removes one unread row of Owner in S1
      const oneRes = await scanClearRoute.POST(
        scanClearEvent({ body: { scanId: S1, mode: 'one', notificationId: ownerUnreadId }, userId: U_OWNER }) as any
      );
      expect(oneRes.status).toBe(200);
      expect(await oneRes.json()).toMatchObject({ ok: true, mode: 'one', deletedCount: 1, unreadCount: 1 });

      // mode: 'unread' -> removes remaining unread row of Owner in S1
      const unreadRes = await scanClearRoute.POST(scanClearEvent({ body: { scanId: S1, mode: 'unread' }, userId: U_OWNER }) as any);
      expect(unreadRes.status).toBe(200);
      expect(await unreadRes.json()).toMatchObject({ ok: true, mode: 'unread', deletedCount: 1, unreadCount: 0 });

      // Member's row in S1 and Owner's row in S2 are untouched
      const remaining = await pool.query(`SELECT scan_id, user_id FROM public.scan_notifications ORDER BY scan_id, user_id`);
      expect(remaining.rows).toEqual([
        { scan_id: S1, user_id: U_MEMBER },
        { scan_id: S2, user_id: U_OWNER }
      ]);

      // mode: 'all' for U_MEMBER in S1
      const allRes = await scanClearRoute.POST(scanClearEvent({ body: { scanId: S1, mode: 'all' }, userId: U_MEMBER }) as any);
      expect(allRes.status).toBe(200);
      expect(await allRes.json()).toMatchObject({ ok: true, mode: 'all', deletedCount: 1, unreadCount: 0 });
    });
  });

  describe('#50 scan_mural_post_versions immutability, grants & RLS', () => {
    it('grants immutable SELECT/INSERT to nox_app (no UPDATE/DELETE) and restricts authenticated RLS to scan leadership & site moderators', async () => {
      const cols = await pool.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'scan_mural_posts' AND column_name IN ('edited_at', 'edited_by')
          ORDER BY column_name`
      );
      expect(cols.rows.map((r) => r.column_name)).toEqual(['edited_at', 'edited_by']);

      const priv = (await pool.query(`
        SELECT
          has_table_privilege('nox_app', 'public.scan_mural_post_versions', 'SELECT') AS app_sel,
          has_table_privilege('nox_app', 'public.scan_mural_post_versions', 'INSERT') AS app_ins,
          has_table_privilege('nox_app', 'public.scan_mural_post_versions', 'UPDATE') AS app_upd,
          has_table_privilege('nox_app', 'public.scan_mural_post_versions', 'DELETE') AS app_del,
          has_table_privilege('nox_readonly', 'public.scan_mural_post_versions', 'SELECT') AS ro_sel,
          has_table_privilege('nox_worker', 'public.scan_mural_post_versions', 'SELECT') AS wk_sel,
          has_table_privilege('nox_outsider', 'public.scan_mural_post_versions', 'SELECT') AS out_sel,
          has_table_privilege('authenticated', 'public.scan_mural_post_versions', 'INSERT') AS auth_ins
      `)).rows[0];
      expect(priv).toEqual({
        app_sel: true,
        app_ins: true,
        app_upd: false,
        app_del: false,
        ro_sel: true,
        wk_sel: true,
        out_sel: false,
        auth_ins: false
      });

      await pool.query(
        `INSERT INTO public.scan_mural_post_versions (post_id, scan_id, version_number, title, content, post_type, edited_by)
         VALUES ($1, $2, 1, 'Old Title', 'Old Body', 'GERAL', $3)`,
        [P1, S1, U_OWNER]
      );

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE authenticated');

        // Scan OWNER sees version history
        await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [U_OWNER]);
        expect((await client.query(`SELECT count(*)::int AS c FROM public.scan_mural_post_versions`)).rows[0].c).toBe(1);

        // Regular scan MEMBER (non-leadership) sees 0 rows
        await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [U_MEMBER]);
        expect((await client.query(`SELECT count(*)::int AS c FROM public.scan_mural_post_versions`)).rows[0].c).toBe(0);

        // Hidden member sees 0 rows
        await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [U_HIDDEN]);
        expect((await client.query(`SELECT count(*)::int AS c FROM public.scan_mural_post_versions`)).rows[0].c).toBe(0);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    });
  });

  describe('#40 personal notification bulk cleanup (delete, clearRead, clearUnread, clearAll)', () => {
    it('deletes only the caller notifications for each cleanup mode and blocks cross-user IDOR delete', async () => {
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO public.notifications (user_id, body, dedupe_key, read_at) VALUES
           ($1, 'owner-read-1', 'k1', now()),
           ($1, 'owner-read-2', 'k2', now()),
           ($1, 'owner-unread-1', 'k3', NULL),
           ($1, 'owner-unread-2', 'k4', NULL),
           ($2, 'member-read-1', 'k5', now()),
           ($2, 'member-unread-1', 'k6', NULL)
         RETURNING id`,
        [U_OWNER, U_MEMBER]
      );
      const memberNotifId = ins.rows[4].id;

      // Cross-user IDOR delete returns 404 ActionFailure and keeps row intact
      const idorFd = new FormData();
      idorFd.set('id', memberNotifId);
      const idorRes: any = await notifPage.actions.delete({
        request: new Request('https://nox.example/notificacoes?/delete', { method: 'POST', body: idorFd }),
        locals: { user: { id: U_OWNER } },
        platform
      } as any);
      expect(idorRes.status).toBe(404);

      // clearRead deletes only owner's 2 read notifications
      const clearReadRes: any = await notifPage.actions.clearRead({
        locals: { user: { id: U_OWNER } },
        platform
      } as any);
      expect(clearReadRes).toMatchObject({ success: true, mode: 'read', deletedCount: 2 });

      // clearUnread deletes only owner's 2 unread notifications
      const clearUnreadRes: any = await notifPage.actions.clearUnread({
        locals: { user: { id: U_OWNER } },
        platform
      } as any);
      expect(clearUnreadRes).toMatchObject({ success: true, mode: 'unread', deletedCount: 2 });

      // Member's 2 notifications remain untouched; clearAll removes only member's rows
      const leftBeforeMemberClear = await pool.query(`SELECT user_id FROM public.notifications`);
      expect(leftBeforeMemberClear.rows).toEqual([{ user_id: U_MEMBER }, { user_id: U_MEMBER }]);

      const clearAllRes: any = await notifPage.actions.clearAll({
        locals: { user: { id: U_MEMBER } },
        platform
      } as any);
      expect(clearAllRes).toMatchObject({ success: true, mode: 'all', deletedCount: 2 });
      expect((await pool.query(`SELECT count(*)::int AS c FROM public.notifications`)).rows[0].c).toBe(0);
    });
  });
});
