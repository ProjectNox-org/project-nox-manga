import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const DATABASE_URL = process.env.RELEASES_REALTIME_TEST_DATABASE_URL || '';
const suite = DATABASE_URL ? describe : describe.skip;
const MIGRATION_PATH = fileURLToPath(
  new URL('../supabase/migrations/20261208210000_realtime_releases_notify.sql', import.meta.url)
);

suite('PG18 trigger LISTEN/NOTIFY for nox_releases_changed', () => {
  let pool: pg.Pool;
  let listener: pg.Client;
  const received: Array<Record<string, any>> = [];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.works (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        slug text NOT NULL,
        kind text NOT NULL DEFAULT 'MANGA',
        published boolean NOT NULL DEFAULT false,
        has_adult_tag boolean NOT NULL DEFAULT false,
        age_rating integer NOT NULL DEFAULT 0,
        content_rating text NOT NULL DEFAULT 'GENERAL',
        latest_chapter_published_at timestamptz
      );
      CREATE TABLE IF NOT EXISTS public.chapters (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        work_id uuid NOT NULL REFERENCES public.works(id) ON DELETE CASCADE,
        number numeric,
        published_at timestamptz
      );
    `);
    await pool.query(readFileSync(MIGRATION_PATH, 'utf8'));

    listener = new pg.Client({ connectionString: DATABASE_URL });
    await listener.connect();
    listener.on('notification', (msg) => {
      if (msg.channel === 'nox_releases_changed' && msg.payload) {
        received.push(JSON.parse(msg.payload));
      }
    });
    await listener.query('LISTEN nox_releases_changed');
  });

  afterAll(async () => {
    await listener?.end().catch(() => {});
    await pool?.end().catch(() => {});
  });

  async function waitForEvent(predicate: (e: Record<string, any>) => boolean, timeoutMs = 1500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = received.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 25));
    }
    return null;
  }

  it('emits immediate NORMAL and ADULT notifications on publish and skips unpublished works/drafts', async () => {
    const W_NORM = '11111111-1111-4111-8111-111111111101';
    const W_ADULT = '11111111-1111-4111-8111-111111111102';
    const W_DRAFT = '11111111-1111-4111-8111-111111111103';

    await pool.query(
      `INSERT INTO public.works (id, slug, kind, published, has_adult_tag, age_rating, content_rating) VALUES
       ($1, 'obra-normal-rt', 'MANHWA', true, false, 0, 'GENERAL'),
       ($2, 'obra-adulta-rt', 'MANGA', true, true, 18, 'ADULT_18'),
       ($3, 'obra-rascunho-rt', 'MANGA', false, false, 0, 'GENERAL')`,
      [W_NORM, W_ADULT, W_DRAFT]
    );

    // 1. Draft work insert & unpublished chapter (published_at IS NULL) must NOT emit
    const CH_DRAFT_WORK = '22222222-2222-4222-8222-222222222201';
    const CH_NORM_DELAYED = '22222222-2222-4222-8222-222222222202';
    await pool.query(`INSERT INTO public.chapters (id, work_id, number, published_at) VALUES ($1, $2, 1, now())`, [CH_DRAFT_WORK, W_DRAFT]);
    await pool.query(`INSERT INTO public.chapters (id, work_id, number, published_at) VALUES ($1, $2, 1, NULL)`, [CH_NORM_DELAYED, W_NORM]);
    await new Promise((r) => setTimeout(r, 120));
    expect(received).toHaveLength(0);

    // 2. Direct published NORMAL chapter INSERT emits NORMAL immediately
    const CH_NORM_1 = '22222222-2222-4222-8222-222222222203';
    await pool.query(`INSERT INTO public.chapters (id, work_id, number, published_at) VALUES ($1, $2, 2, now())`, [CH_NORM_1, W_NORM]);
    const ev1 = await waitForEvent((e) => e.chapterId === CH_NORM_1);
    expect(ev1).toMatchObject({ op: 'INSERT', mode: 'NORMAL', workSlug: 'obra-normal-rt', kind: 'MANHWA' });

    // 3. Direct published ADULT chapter INSERT emits ADULT immediately
    const CH_ADULT_1 = '22222222-2222-4222-8222-222222222204';
    await pool.query(`INSERT INTO public.chapters (id, work_id, number, published_at) VALUES ($1, $2, 1, now())`, [CH_ADULT_1, W_ADULT]);
    const ev2 = await waitForEvent((e) => e.chapterId === CH_ADULT_1);
    expect(ev2).toMatchObject({ op: 'INSERT', mode: 'ADULT', workSlug: 'obra-adulta-rt', kind: 'MANGA' });

    // 4. Transition published_at NULL -> now() on previously draft chapter emits UPDATE immediately
    await pool.query(`UPDATE public.chapters SET published_at = now() WHERE id = $1`, [CH_NORM_DELAYED]);
    const ev3 = await waitForEvent((e) => e.chapterId === CH_NORM_DELAYED && e.op === 'UPDATE');
    expect(ev3).toMatchObject({ op: 'UPDATE', mode: 'NORMAL', workSlug: 'obra-normal-rt' });
  });
});
