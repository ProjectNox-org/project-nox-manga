import { afterEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REACTIONS_MIGRATION = readFileSync(
  fileURLToPath(new URL('../supabase/migrations/20261207201000_comment_reactions.sql', import.meta.url)),
  'utf8'
);
const COMMENTS_SVELTE = readFileSync(
  fileURLToPath(new URL('../src/lib/components/Comments.svelte', import.meta.url)),
  'utf8'
);

const dbHolder = vi.hoisted(() => ({
  db: null as PGlite | null
}));

vi.mock('$lib/server/postgres', () => ({
  executePostgresSql: vi.fn(async (sql: string, params: any[] = []) => {
    if (!dbHolder.db) throw new Error('PGlite not initialized');
    const res = await dbHolder.db.query(sql, params);
    return { rows: res.rows as any[], rowCount: res.affectedRows ?? res.rows.length };
  }),
  withPostgresTransaction: vi.fn(async (_env: any, operation: (client: any) => Promise<any>) => {
    if (!dbHolder.db) throw new Error('PGlite not initialized');
    await dbHolder.db.query('BEGIN');
    try {
      const client = {
        query: async (sql: string, params: any[] = []) => {
          const res = await dbHolder.db!.query(sql, params);
          return { rows: res.rows as any[], rowCount: res.affectedRows ?? res.rows.length };
        }
      };
      const out = await operation(client);
      await dbHolder.db.query('COMMIT');
      return out;
    } catch (err) {
      await dbHolder.db.query('ROLLBACK').catch(() => {});
      throw err;
    }
  })
}));

import { GET as getReactions, POST as postReaction } from '../src/routes/api/comments/reactions/+server';
import { GET as searchGifs } from '../src/routes/api/gifs/search/+server';
import { GET as searchMentions } from '../src/routes/api/mentions/search/+server';

const U_MIAKA = '11111111-1111-4111-8111-111111111111';
const U_AWER = '22222222-2222-4222-8222-222222222222';
const U_PRIS = '33333333-3333-4333-8333-333333333333';
const WORK_1 = '44444444-4444-4444-8444-444444444444';
const COMMENT_1 = '55555555-5555-4555-8555-555555555555';

async function setupPgliteSchema(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid; $$;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
    END $$;
    CREATE TABLE public.members (
      id uuid PRIMARY KEY,
      username text NOT NULL,
      display_name text,
      email text,
      avatar_id text,
      avatar_crop jsonb,
      xp integer NOT NULL DEFAULT 0
    );
    CREATE TABLE public.works (
      id uuid PRIMARY KEY,
      title text NOT NULL
    );
    CREATE TABLE public.comments (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      work_id uuid NOT NULL REFERENCES public.works(id) ON DELETE CASCADE,
      body text NOT NULL,
      removed boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE public.comment_likes (
      user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
      comment_id uuid NOT NULL REFERENCES public.comments(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, comment_id)
    );
  `);

  await db.query(
    `INSERT INTO public.members (id, username, display_name, email, xp) VALUES
      ($1, 'miakasan', 'Míaka San', 'miaka@secret.invalid', 500),
      ($2, 'awerkori', 'Awerkori', 'awer@secret.invalid', 900),
      ($3, 'pristan', 'Prístan', 'pris@secret.invalid', 300);`,
    [U_MIAKA, U_AWER, U_PRIS]
  );
  await db.query(`INSERT INTO public.works (id, title) VALUES ($1, 'Obra Teste');`, [WORK_1]);
  await db.query(
    `INSERT INTO public.comments (id, user_id, work_id, body) VALUES ($1, $2, $3, 'Comentário de teste');`,
    [COMMENT_1, U_AWER, WORK_1]
  );
  await db.query(
    `INSERT INTO public.comment_likes (user_id, comment_id) VALUES ($1, $2);`,
    [U_MIAKA, COMMENT_1]
  );

  // Execute the new migration twice to prove idempotency + backfill
  await db.exec(REACTIONS_MIGRATION);
  await db.exec(REACTIONS_MIGRATION);

  dbHolder.db = db;
  return db;
}

describe('N26 comment_reactions migration & API', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    if (dbHolder.db) {
      await dbHolder.db.close();
      dbHolder.db = null;
    }
  });

  it('backfills comment_likes as ❤️ idempotently and supports multi-emoji toggles with zero XP', async () => {
    const db = await setupPgliteSchema();

    const backfilled = await db.query<{ comment_id: string; user_id: string; emoji: string }>(
      `SELECT comment_id, user_id, emoji FROM public.comment_reactions;`
    );
    expect(backfilled.rows).toEqual([
      { comment_id: COMMENT_1, user_id: U_MIAKA, emoji: '❤️' }
    ]);

    // GET batch reactions as U_AWER
    const getRes = await getReactions({
      url: new URL(`https://nox.invalid/api/comments/reactions?ids=${COMMENT_1}`),
      locals: { user: { id: U_AWER } },
      platform: {}
    } as any);
    expect(getRes.status).toBe(200);
    const getData = await getRes.json();
    expect(getData.reactionsByComment[COMMENT_1]).toMatchObject({
      totalCount: 1,
      viewerReactions: []
    });
    expect(getData.reactionsByComment[COMMENT_1].counts[0]).toMatchObject({
      emoji: '❤️',
      count: 1,
      viewerReacted: false
    });

    // POST toggle 🔥 -> adds 🔥 with xpAwarded: false
    const addFireRes = await postReaction({
      request: new Request('https://nox.invalid/api/comments/reactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commentId: COMMENT_1, emoji: '🔥', mode: 'toggle' })
      }),
      locals: { user: { id: U_AWER } },
      platform: {}
    } as any);
    expect(addFireRes.status).toBe(200);
    const addFireData = await addFireRes.json();
    expect(addFireData.reacted).toBe(true);
    expect(addFireData.xpAwarded).toBe(false);
    expect(addFireData.viewerReactions).toEqual(['🔥']);
    expect(addFireData.totalCount).toBe(2);

    // POST toggle ❤️ as U_MIAKA removes both comment_reactions ❤️ and legacy comment_likes row
    const removeHeartRes = await postReaction({
      request: new Request('https://nox.invalid/api/comments/reactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commentId: COMMENT_1, emoji: '❤️', mode: 'toggle' })
      }),
      locals: { user: { id: U_MIAKA } },
      platform: {}
    } as any);
    const removeHeartData = await removeHeartRes.json();
    expect(removeHeartData.reacted).toBe(false);
    expect(removeHeartData.totalCount).toBe(1);

    const remainingLegacy = await db.query(`SELECT * FROM public.comment_likes;`);
    expect(remainingLegacy.rows.length).toBe(0);

    // Rejects non-emoji / XSS injection payloads
    await expect(
      postReaction({
        request: new Request('https://nox.invalid/api/comments/reactions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ commentId: COMMENT_1, emoji: '<script>' })
        }),
        locals: { user: { id: U_AWER } },
        platform: {}
      } as any)
    ).rejects.toMatchObject({ status: 400 });
  }, 30_000);
});

describe('N14/N15 mentions search normalization & privacy', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    if (dbHolder.db) {
      await dbHolder.db.close();
      dbHolder.db = null;
    }
  });

  it('matches @miakasan, @awerkori, @miaka, @pris accent-insensitively across username & display_name without exposing email', async () => {
    await setupPgliteSchema();

    for (const [query, expectedUsername] of [
      ['miakasan', 'miakasan'],
      ['awerkori', 'awerkori'],
      ['miaka', 'miakasan'],
      ['pris', 'pristan']
    ] as const) {
      const res = await searchMentions({
        url: new URL(`https://nox.invalid/api/mentions/search?q=${encodeURIComponent(query)}`),
        locals: { user: null },
        platform: {}
      } as any);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.ok).toBe(true);
      expect(data.candidates.length).toBeGreaterThan(0);
      expect(data.candidates[0].username).toBe(expectedUsername);
      expect(data.candidates[0].profileUrl).toBe(`/u/${expectedUsername}`);
      expect(JSON.stringify(data)).not.toContain('secret.invalid');
      expect('email' in data.candidates[0]).toBe(false);
    }
  }, 30_000);
});

describe('N16 GIF search proxy endpoint', () => {
  const prevKlipy = process.env.KLIPY_API_KEY;
  const prevGiphy = process.env.GIPHY_API_KEY;

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevKlipy === undefined) delete process.env.KLIPY_API_KEY;
    else process.env.KLIPY_API_KEY = prevKlipy;
    if (prevGiphy === undefined) delete process.env.GIPHY_API_KEY;
    else process.env.GIPHY_API_KEY = prevGiphy;
  });

  it('serves free keyless fallback GIFs without requiring KLIPY_API_KEY / GIPHY_API_KEY', async () => {
    delete process.env.KLIPY_API_KEY;
    delete process.env.GIPHY_API_KEY;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ url: 'https://cdn.otakugifs.xyz/gifs/happy/Tkyfzl77pR.gif' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const res = await searchGifs({
      url: new URL('https://nox.invalid/api/gifs/search?q=anime&limit=4'),
      platform: { env: {} }
    } as any);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.available).toBe(true);
    expect(['otakugifs', 'wikimedia', 'curated']).toContain(body.provider);
    expect(Array.isArray(body.items)).toBe(true);
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items[0].gifUrl).toMatch(/^https:\/\//);
  });

  it('proxies sized GIPHY URLs when GIPHY_API_KEY is provided via env without leaking the key', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'gif-1',
              title: 'Anime Cheer',
              images: {
                fixed_width_small: { url: 'http://media.giphy.com/media/abc/100w.gif', width: 100, height: 80 },
                fixed_width: { url: 'https://media.giphy.com/media/abc/200w.gif', width: 200, height: 160 }
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const res = await searchGifs({
      url: new URL('https://nox.invalid/api/gifs/search?q=anime&limit=5'),
      platform: { env: { GIPHY_API_KEY: 'secret-test-key-123' } }
    } as any);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const payload = await res.json();
    expect(payload).toEqual({
      ok: true,
      available: true,
      reason: null,
      provider: 'giphy',
      items: [
        {
          id: 'gif-1',
          title: 'Anime Cheer',
          previewUrl: 'https://media.giphy.com/media/abc/100w.gif',
          gifUrl: 'https://media.giphy.com/media/abc/200w.gif',
          width: 200,
          height: 160,
          provider: 'giphy'
        }
      ]
    });
    expect(JSON.stringify(payload)).not.toContain('secret-test-key-123');
  });
});

describe('N08 / N21 / N22 Comments.svelte invariants', () => {
  it('applies gifPerf, wraps mobile toolbars with >=36-40px targets, and fixes double-darkened comment banners', () => {
    expect(COMMENTS_SVELTE).toContain('use:gifPerf');
    expect(COMMENTS_SVELTE).toContain('EmojiPicker');
    expect(COMMENTS_SVELTE).toContain('GifPicker');
    expect(COMMENTS_SVELTE).toContain('.comment-card-modern.has-comment-banner');
    expect(COMMENTS_SVELTE).not.toMatch(/\.comment-banner-bg\s*\{[^}]*opacity:\s*0\.16/);
    expect(COMMENTS_SVELTE).not.toContain('rgba(12, 14, 24, 0.95)');
    expect(COMMENTS_SVELTE).toMatch(/\.toolbar-helpers\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(COMMENTS_SVELTE).toMatch(/\.inline-helpers\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(COMMENTS_SVELTE).toMatch(/min-height:\s*40px/);
  });
});
