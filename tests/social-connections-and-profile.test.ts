import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const pgliteHolder = vi.hoisted(() => ({ db: null as PGlite | null }));

vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (sql: string, params: unknown[] = []) => {
    return pgliteHolder.db!.query(sql, params);
  }
}));

import { GET as connectionsGet } from '../src/routes/api/social/connections/+server';
import { POST as followPost } from '../src/routes/api/social/follow/+server';

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const VIEWER_ID = '22222222-2222-4222-8222-222222222222';
const ALICE_ID = '33333333-3333-4333-8333-333333333333';
const BOB_ID = '44444444-4444-4444-8444-444444444444';
const BLOCKED_ID = '55555555-5555-4555-8555-555555555555';
const MISSING_ID = '99999999-9999-4999-8999-999999999999';

async function setupSocialDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE public.members (
      id uuid PRIMARY KEY,
      username text NOT NULL UNIQUE,
      display_name text NOT NULL,
      avatar_id text,
      avatar_crop jsonb,
      avatar_frame_id text,
      name_color text,
      xp integer NOT NULL DEFAULT 0,
      season_xp integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.user_follows (
      follower_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      following_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (follower_id, following_id)
    );
    CREATE TABLE public.user_blocks (
      user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      blocked_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, blocked_id)
    );
  `);

  await db.query(
    `INSERT INTO public.members (id, username, display_name, avatar_id, avatar_frame_id, name_color, xp, season_xp)
     VALUES
       ($1::uuid, 'awerkori', 'Awerkori', 'av-owner', 'frame_cosmic_nox', '#a855f7', 1200, 14500),
       ($2::uuid, 'leitor_nox', 'Leitor Nox', 'av-viewer', NULL, '#38bdf8', 300, 900),
       ($3::uuid, 'alice_scans', 'Alice Scans', 'av-alice', 'moldura-ouro', '#dfc28d', 700, 3200),
       ($4::uuid, 'bob_otaku', 'Bob Otaku', NULL, NULL, NULL, 150, 150),
       ($5::uuid, 'blocked_user', 'Usuário Bloqueado', NULL, NULL, NULL, 50, 50);`,
    [OWNER_ID, VIEWER_ID, ALICE_ID, BOB_ID, BLOCKED_ID]
  );

  // OWNER is followed by ALICE, BOB, and BLOCKED_ID.
  // OWNER follows ALICE and VIEWER.
  // ALICE follows VIEWER (so from VIEWER perspective, ALICE "follows_viewer" = true -> Seguir de volta!).
  // VIEWER follows BOB.
  // VIEWER blocked BLOCKED_ID.
  await db.query(
    `INSERT INTO public.user_follows (follower_id, following_id, created_at)
     VALUES
       ($3::uuid, $1::uuid, now() - interval '1 hour'),
       ($4::uuid, $1::uuid, now() - interval '2 hours'),
       ($5::uuid, $1::uuid, now() - interval '3 hours'),
       ($1::uuid, $3::uuid, now() - interval '30 minutes'),
       ($1::uuid, $2::uuid, now() - interval '15 minutes'),
       ($3::uuid, $2::uuid, now() - interval '10 minutes'),
       ($2::uuid, $4::uuid, now() - interval '5 minutes');`,
    [OWNER_ID, VIEWER_ID, ALICE_ID, BOB_ID, BLOCKED_ID]
  );

  await db.query(
    `INSERT INTO public.user_blocks (user_id, blocked_id) VALUES ($1::uuid, $2::uuid);`,
    [VIEWER_ID, BLOCKED_ID]
  );

  pgliteHolder.db = db;
  return db;
}

describe('Social connections & follow API integration', () => {
  beforeEach(async () => {
    await setupSocialDb();
  });

  it('lists real followers with search, mutual follow flags, block filtering and self indicator', async () => {
    const res = await connectionsGet({
      url: new URL(`https://projectnox.org/api/social/connections?userId=${OWNER_ID}&tab=followers`),
      locals: { user: { id: VIEWER_ID } },
      platform: {},
      setHeaders: vi.fn()
    } as never);

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.ok).toBe(true);
    expect(body.tab).toBe('followers');
    expect(body.restricted).toBe(false);
    expect(body.followersCount).toBe(3);
    expect(body.followingCount).toBe(2);
    // BLOCKED_ID is excluded for VIEWER even though counted in owner total
    expect(body.items.map((i: { username: string }) => i.username)).toEqual([
      'alice_scans',
      'bob_otaku'
    ]);

    const alice = body.items[0];
    expect(alice.viewer_is_following).toBe(false);
    expect(alice.follows_viewer).toBe(true); // enables "Seguir de volta"
    expect(alice.is_self).toBe(false);
    expect(alice.level).toBeGreaterThan(1);

    const bob = body.items[1];
    expect(bob.viewer_is_following).toBe(true);
    expect(bob.follows_viewer).toBe(false);

    // Following tab marks viewer as is_self
    const followingRes = await connectionsGet({
      url: new URL(`https://projectnox.org/api/social/connections?userId=${OWNER_ID}&tab=following`),
      locals: { user: { id: VIEWER_ID } },
      platform: {},
      setHeaders: vi.fn()
    } as never);
    const followingBody = await followingRes.json();
    const selfRow = followingBody.items.find((i: { id: string }) => i.id === VIEWER_ID);
    expect(selfRow?.is_self).toBe(true);

    // Search with @ prefix works across username/display_name
    const searchRes = await connectionsGet({
      url: new URL(`https://projectnox.org/api/social/connections?userId=${OWNER_ID}&tab=followers&q=@ali`),
      locals: { user: { id: VIEWER_ID } },
      platform: {},
      setHeaders: vi.fn()
    } as never);
    const searchBody = await searchRes.json();
    expect(searchBody.items).toHaveLength(1);
    expect(searchBody.items[0].username).toBe('alice_scans');
  });

  it('supports pagination and anonymous visitors cleanly', async () => {
    const page1Res = await connectionsGet({
      url: new URL(`https://projectnox.org/api/social/connections?userId=${OWNER_ID}&tab=followers&limit=2&offset=0`),
      locals: {},
      platform: {},
      setHeaders: vi.fn()
    } as never);
    const page1 = await page1Res.json();
    expect(page1.viewerAuthenticated).toBe(false);
    expect(page1.items).toHaveLength(2);
    expect(page1.total).toBe(3);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(2);
    expect(page1.items.every((i: { viewer_is_following: boolean }) => !i.viewer_is_following)).toBe(true);

    const page2Res = await connectionsGet({
      url: new URL(`https://projectnox.org/api/social/connections?userId=${OWNER_ID}&tab=followers&limit=2&offset=2`),
      locals: {},
      platform: {},
      setHeaders: vi.fn()
    } as never);
    const page2 = await page2Res.json();
    expect(page2.items).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
  });

  it('returns restricted state when viewer and profile owner share a block', async () => {
    const res = await connectionsGet({
      url: new URL(`https://projectnox.org/api/social/connections?userId=${BLOCKED_ID}&tab=followers`),
      locals: { user: { id: VIEWER_ID } },
      platform: {},
      setHeaders: vi.fn()
    } as never);
    const body = await res.json();
    expect(body.restricted).toBe(true);
    expect(body.items).toEqual([]);
  });

  it('persists follow and unfollow across database queries and blocks invalid operations', async () => {
    // VIEWER follows OWNER explicitly
    const followRes = await followPost({
      request: new Request('https://projectnox.org/api/social/follow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUserId: OWNER_ID, action: 'follow' })
      }),
      locals: { user: { id: VIEWER_ID } },
      platform: {}
    } as never);
    const followJson = await followRes.json();
    expect(followJson.following).toBe(true);
    expect(followJson.followersCount).toBe(4);

    // Repeating explicit follow stays idempotent (no duplicate PK error or count inflation)
    const repeatRes = await followPost({
      request: new Request('https://projectnox.org/api/social/follow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUserId: OWNER_ID, action: 'follow' })
      }),
      locals: { user: { id: VIEWER_ID } },
      platform: {}
    } as never);
    const repeatJson = await repeatRes.json();
    expect(repeatJson.following).toBe(true);
    expect(repeatJson.followersCount).toBe(4);

    // Unfollow removes persisted row
    const unfollowRes = await followPost({
      request: new Request('https://projectnox.org/api/social/follow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetUserId: OWNER_ID, action: 'unfollow' })
      }),
      locals: { user: { id: VIEWER_ID } },
      platform: {}
    } as never);
    const unfollowJson = await unfollowRes.json();
    expect(unfollowJson.following).toBe(false);
    expect(unfollowJson.followersCount).toBe(3);

    // Unauthenticated rejected
    await expect(
      followPost({
        request: new Request('https://projectnox.org/api/social/follow', {
          method: 'POST',
          body: JSON.stringify({ targetUserId: OWNER_ID })
        }),
        locals: {},
        platform: {}
      } as never)
    ).rejects.toMatchObject({ status: 401 });

    // Self-follow rejected
    await expect(
      followPost({
        request: new Request('https://projectnox.org/api/social/follow', {
          method: 'POST',
          body: JSON.stringify({ targetUserId: VIEWER_ID, action: 'follow' })
        }),
        locals: { user: { id: VIEWER_ID } },
        platform: {}
      } as never)
    ).rejects.toMatchObject({ status: 400 });

    // Invalid UUID rejected
    await expect(
      followPost({
        request: new Request('https://projectnox.org/api/social/follow', {
          method: 'POST',
          body: JSON.stringify({ targetUserId: 'not-a-uuid' })
        }),
        locals: { user: { id: VIEWER_ID } },
        platform: {}
      } as never)
    ).rejects.toMatchObject({ status: 400 });

    // Blocked follow rejected
    await expect(
      followPost({
        request: new Request('https://projectnox.org/api/social/follow', {
          method: 'POST',
          body: JSON.stringify({ targetUserId: BLOCKED_ID, action: 'follow' })
        }),
        locals: { user: { id: VIEWER_ID } },
        platform: {}
      } as never)
    ).rejects.toMatchObject({ status: 403 });

    // Nonexistent user rejected
    await expect(
      followPost({
        request: new Request('https://projectnox.org/api/social/follow', {
          method: 'POST',
          body: JSON.stringify({ targetUserId: MISSING_ID, action: 'follow' })
        }),
        locals: { user: { id: VIEWER_ID } },
        platform: {}
      } as never)
    ).rejects.toMatchObject({ status: 404 });
  });
});
