import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  classifyWorkAudience,
  isAdultTag,
  isAdultWork,
  isStrictlyNormalWork,
  normalizeHomeMode,
  parseOptionalHomeMode
} from '../src/lib/adult-classification';
import {
  workHasAdultTagSql,
  workIsAdultSql,
  workIsNormalSql,
  workModeSql
} from '../src/lib/server/adult-classification';
import {
  invalidateHomePublicCache,
  readHomePublicCache,
  writeHomePublicCache
} from '../src/lib/server/home-cache';

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8');

async function createTestPgDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE public.works (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      slug text NOT NULL UNIQUE,
      title text NOT NULL,
      aliases text[] DEFAULT ARRAY[]::text[],
      synopsis text DEFAULT '',
      description text DEFAULT '',
      author text DEFAULT 'Autor',
      artist text DEFAULT 'Artista',
      kind text NOT NULL DEFAULT 'MANGA',
      status text NOT NULL DEFAULT 'ONGOING',
      year integer DEFAULT 2026,
      age_rating integer,
      published boolean NOT NULL DEFAULT true,
      featured boolean NOT NULL DEFAULT false,
      cover_id uuid,
      content_rating text,
      views_total integer NOT NULL DEFAULT 0,
      first_published_at timestamptz NOT NULL DEFAULT now(),
      latest_chapter_published_at timestamptz,
      search_text text,
      updated_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.tags (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL UNIQUE,
      slug text NOT NULL UNIQUE,
      kind text NOT NULL DEFAULT 'GENRE'
    );

    CREATE TABLE public.work_tags (
      work_id uuid NOT NULL REFERENCES public.works(id) ON DELETE CASCADE,
      tag_id uuid NOT NULL REFERENCES public.tags(id) ON DELETE CASCADE,
      PRIMARY KEY (work_id, tag_id)
    );

    CREATE TABLE public.chapters (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      work_id uuid NOT NULL REFERENCES public.works(id) ON DELETE CASCADE,
      number numeric,
      display_number text,
      canonical_chapter_key text,
      chapter_order_key numeric,
      chapter_kind text DEFAULT 'CHAPTER',
      edition text,
      language text DEFAULT 'pt-BR',
      title text,
      published_at timestamptz,
      views_total integer NOT NULL DEFAULT 0
    );

    CREATE TABLE public.chapter_views (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      chapter_id uuid NOT NULL REFERENCES public.chapters(id) ON DELETE CASCADE,
      visitor_key text NOT NULL,
      viewed_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE public.reading (
      user_id uuid NOT NULL,
      chapter_id uuid NOT NULL REFERENCES public.chapters(id) ON DELETE CASCADE,
      page integer NOT NULL DEFAULT 1,
      max_page integer NOT NULL DEFAULT 1,
      completed_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, chapter_id)
    );

    CREATE TABLE public.members (
      id uuid PRIMARY KEY,
      age_status text
    );

    CREATE TABLE public.hero_discovery_selection (
      rotation_slot bigint NOT NULL,
      adult_allowed boolean NOT NULL,
      work_ids uuid[] NOT NULL,
      selected_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (rotation_slot, adult_allowed)
    );
  `);
  return db;
}

async function seedSegregationDataset(db: PGlite) {
  await db.exec(`
    INSERT INTO public.tags (id, name, slug, kind) VALUES
      ('10000000-0000-4000-8000-000000000001', 'Ação', 'acao', 'GENRE'),
      ('10000000-0000-4000-8000-000000000002', 'Adulto (+18)', 'adulto-18', 'GENRE'),
      ('10000000-0000-4000-8000-000000000003', 'Hentai', 'hentai', 'TAG'),
      ('10000000-0000-4000-8000-000000000004', 'Jovem Adulto', 'jovem-adulto', 'TAG');
  `);

  const userId = '99999999-0000-4000-8000-000000000001';
  await db.query(`INSERT INTO public.members (id, age_status) VALUES ($1, 'ADULT');`, [userId]);

  // 6 obras normais (inclui tag "Jovem Adulto" para garantir ausência de falso positivo)
  for (let i = 1; i <= 6; i++) {
    const wid = `20000000-0000-4000-8000-00000000000${i}`;
    const cid = `30000000-0000-4000-8000-00000000000${i}`;
    const covId = `40000000-0000-4000-8000-00000000000${i}`;
    const ts = new Date(Date.now() - i * 60_000).toISOString();
    await db.query(
      `INSERT INTO public.works (
         id, slug, title, synopsis, kind, status, age_rating, published, cover_id,
         content_rating, views_total, first_published_at, latest_chapter_published_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, 'MANHWA', 'ONGOING', 12, true, $5,
         'GENERAL', $6, $7::timestamptz, $7::timestamptz, $7::timestamptz
       );`,
      [
        wid,
        `normal-work-${i}`,
        `Obra Normal ${i}`,
        `Sinopse longa e válida da obra normal número ${i} sobre aventura e fantasia sem conteúdo adulto.`,
        covId,
        1000 - i * 10,
        ts
      ]
    );
    await db.query(`INSERT INTO public.work_tags (work_id, tag_id) VALUES ($1, '10000000-0000-4000-8000-000000000001');`, [wid]);
    if (i === 1) {
      await db.query(`INSERT INTO public.work_tags (work_id, tag_id) VALUES ($1, '10000000-0000-4000-8000-000000000004');`, [wid]);
    }
    await db.query(
      `INSERT INTO public.chapters (id, work_id, number, display_number, canonical_chapter_key, chapter_order_key, title, published_at)
       VALUES ($1, $2, 1, '1', 'default:1', 1, 'Cap 1', $3::timestamptz);`,
      [cid, wid, ts]
    );
    await db.query(
      `INSERT INTO public.chapter_views (chapter_id, visitor_key, viewed_at)
       SELECT $1, 'v-' || g, now() - interval '1 day' FROM generate_series(1, $2) AS g;`,
      [cid, 20 - i]
    );
    if (i <= 5) {
      await db.query(
        `INSERT INTO public.reading (user_id, chapter_id, page, max_page, updated_at)
         VALUES ($1, $2, 3, 20, $3::timestamptz);`,
        [userId, cid, ts]
      );
    }
  }

  // 8 obras adultas cobrindo ADULT_18, inconsistente age_rating=18 e inconsistente tag adulta
  for (let i = 1; i <= 8; i++) {
    const wid = `50000000-0000-4000-8000-00000000000${i}`;
    const cid = `60000000-0000-4000-8000-00000000000${i}`;
    const covId = `70000000-0000-4000-8000-00000000000${i}`;
    const ts = new Date(Date.now() - (i + 10) * 60_000).toISOString();
    const contentRating = i <= 6 ? 'ADULT_18' : 'GENERAL';
    const ageRating = i === 7 ? 18 : i === 8 ? 12 : 18;
    await db.query(
      `INSERT INTO public.works (
         id, slug, title, synopsis, kind, status, age_rating, published, cover_id,
         content_rating, views_total, first_published_at, latest_chapter_published_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, 'MANGA', 'ONGOING', $5, true, $6,
         $7, $8, $9::timestamptz, $9::timestamptz, $9::timestamptz
       );`,
      [
        wid,
        `adult-work-${i}`,
        `Obra Adulta ${i}`,
        `Sinopse longa e válida da obra adulta número ${i} destinada exclusivamente a leitores maiores de idade.`,
        ageRating,
        covId,
        contentRating,
        500 - i * 10,
        ts
      ]
    );
    if (i <= 6) {
      await db.query(`INSERT INTO public.work_tags (work_id, tag_id) VALUES ($1, '10000000-0000-4000-8000-000000000002');`, [wid]);
    }
    if (i === 8) {
      await db.query(`INSERT INTO public.work_tags (work_id, tag_id) VALUES ($1, '10000000-0000-4000-8000-000000000003');`, [wid]);
    }
    await db.query(
      `INSERT INTO public.chapters (id, work_id, number, display_number, canonical_chapter_key, chapter_order_key, title, published_at)
       VALUES ($1, $2, 1, '1', 'default:1', 1, 'Cap 1', $3::timestamptz);`,
      [cid, wid, ts]
    );
    await db.query(
      `INSERT INTO public.chapter_views (chapter_id, visitor_key, viewed_at)
       SELECT $1, 'va-' || g, now() - interval '2 days' FROM generate_series(1, $2) AS g;`,
      [cid, 15 - i]
    );
    await db.query(
      `INSERT INTO public.reading (user_id, chapter_id, page, max_page, updated_at)
       VALUES ($1, $2, 5, 25, $3::timestamptz);`,
      [userId, cid, ts]
    );
  }

  // 1 obra ambígua (content_rating nulo e age_rating nulo, sem tags adultas) — não deve vazar na Home normal
  await db.query(
    `INSERT INTO public.works (
       id, slug, title, synopsis, kind, status, age_rating, published, cover_id,
       content_rating, views_total
     ) VALUES (
       '80000000-0000-4000-8000-000000000001',
       'ambiguous-work',
       'Obra Ambígua',
       'Sinopse longa e válida de obra sem classificação definida que deve ser isolada por precaução.',
       'MANGA', 'ONGOING', NULL, true, '81000000-0000-4000-8000-000000000001',
       NULL, 9999
     );`
  );

  return { userId };
}

describe('centralized adult classification rules', () => {
  it('classifies normal, adult, inconsistent, and ambiguous works conservatively', () => {
    expect(normalizeHomeMode('adult')).toBe('ADULT');
    expect(normalizeHomeMode('adulto')).toBe('ADULT');
    expect(normalizeHomeMode('anything')).toBe('NORMAL');
    expect(parseOptionalHomeMode(null)).toBeNull();
    expect(parseOptionalHomeMode('adult')).toBe('ADULT');
    expect(parseOptionalHomeMode('normal')).toBe('NORMAL');

    expect(classifyWorkAudience({ content_rating: 'GENERAL', age_rating: 12 })).toBe('NORMAL');
    expect(classifyWorkAudience({ content_rating: 'ADULT_18', age_rating: 18 })).toBe('ADULT');
    expect(classifyWorkAudience({ content_rating: 'GENERAL', age_rating: 18 })).toBe('ADULT');
    expect(
      classifyWorkAudience({
        content_rating: 'GENERAL',
        age_rating: 12,
        tags: [{ slug: 'hentai', name: 'Hentai' }]
      })
    ).toBe('ADULT');
    expect(
      classifyWorkAudience({
        content_rating: 'GENERAL',
        age_rating: 12,
        tags: [{ slug: 'jovem-adulto', name: 'Jovem Adulto' }]
      })
    ).toBe('NORMAL');
    expect(classifyWorkAudience({ content_rating: null, age_rating: null })).toBe('AMBIGUOUS');
    expect(classifyWorkAudience({ content_rating: 'UNKNOWN_X', age_rating: 12 })).toBe('AMBIGUOUS');

    expect(isAdultWork({ content_rating: 'ADULT_18' })).toBe(true);
    expect(isStrictlyNormalWork({ content_rating: 'GENERAL', age_rating: 14 })).toBe(true);
    expect(isStrictlyNormalWork({ content_rating: null, age_rating: null })).toBe(false);
    expect(isAdultTag({ slug: 'adulto-18', name: 'Adulto (+18)' })).toBe(true);
    expect(isAdultTag({ slug: 'jovem-adulto', name: 'Jovem Adulto' })).toBe(false);
  });

  it('enforces disjoint SQL classification in real PostgreSQL (PGlite) including inconsistencies', async () => {
    const db = await createTestPgDb();
    try {
      await seedSegregationDataset(db);

      const normalRes = await db.query<{ slug: string }>(
        `SELECT w.slug FROM public.works w WHERE w.published = true AND ${workModeSql('NORMAL', 'w')} ORDER BY w.slug`
      );
      const adultRes = await db.query<{ slug: string }>(
        `SELECT w.slug FROM public.works w WHERE w.published = true AND ${workModeSql('ADULT', 'w')} ORDER BY w.slug`
      );
      const overlapRes = await db.query<{ slug: string }>(
        `SELECT w.slug FROM public.works w WHERE ${workIsNormalSql('w')} AND ${workIsAdultSql('w')}`
      );

      expect(normalRes.rows.map((r) => r.slug)).toEqual([
        'normal-work-1',
        'normal-work-2',
        'normal-work-3',
        'normal-work-4',
        'normal-work-5',
        'normal-work-6'
      ]);
      expect(adultRes.rows.map((r) => r.slug)).toEqual([
        'adult-work-1',
        'adult-work-2',
        'adult-work-3',
        'adult-work-4',
        'adult-work-5',
        'adult-work-6',
        'adult-work-7',
        'adult-work-8'
      ]);
      expect(overlapRes.rows).toEqual([]);
      expect(workHasAdultTagSql('w')).toContain('EXISTS');
    } finally {
      await db.close();
    }
  });
});

describe('home caches, loaders, and endpoints segregation', () => {
  beforeEach(() => {
    vi.resetModules();
    invalidateHomePublicCache();
  });

  it('keeps home-cache strictly isolated per mode', () => {
    writeHomePublicCache({ timestamp: Date.now(), works: [{ id: 'n1' }], recentReleases: [], mostReadWorks: [] }, 'NORMAL');
    writeHomePublicCache({ timestamp: Date.now(), works: [{ id: 'a1' }], recentReleases: [], mostReadWorks: [] }, 'ADULT');

    expect(readHomePublicCache('NORMAL')?.works).toEqual([{ id: 'n1' }]);
    expect(readHomePublicCache('ADULT')?.works).toEqual([{ id: 'a1' }]);

    invalidateHomePublicCache('ADULT');
    expect(readHomePublicCache('NORMAL')?.works).toEqual([{ id: 'n1' }]);
    expect(readHomePublicCache('ADULT')).toBeNull();

    invalidateHomePublicCache();
    expect(readHomePublicCache('NORMAL')).toBeNull();
  });

  it('segregates all 5 Home sections, pagination, and reading history in real PGlite end-to-end', async () => {
    const db = await createTestPgDb();
    try {
      const { userId } = await seedSegregationDataset(db);
      const env = {
        HYPERDRIVE: { connectionString: 'postgresql://nox_test:nox_test@127.0.0.1:54329/test' }
      };

      vi.doMock('pg', () => {
        const runQuery = async (sql: string, params: any[] = []) => {
          const res = await db.query(sql, params);
          return { rows: res.rows as any[], rowCount: res.rows.length };
        };
        class MockPool {
          query = runQuery;
          end = vi.fn().mockResolvedValue(undefined);
          on = vi.fn();
          connect = vi.fn(async () => new MockClient());
        }
        class MockClient {
          connect = vi.fn().mockResolvedValue(undefined);
          query = runQuery;
          release = vi.fn();
          end = vi.fn().mockResolvedValue(undefined);
        }
        return { default: { Client: MockClient, Pool: MockPool }, Client: MockClient, Pool: MockPool };
      });

      const { loadHomePage } = await import('../src/lib/server/home-loader');
      const { getHeroDiscovery, invalidateHeroDiscoveryCache } = await import('../src/lib/server/hero-discovery');
      const { invalidateTrendingCache } = await import('../src/lib/server/trending');
      const { GET: heroGet } = await import('../src/routes/api/hero/+server');
      const { GET: trendingGet } = await import('../src/routes/api/trending/+server');
      const { GET: worksGet } = await import('../src/routes/api/works/+server');
      const { GET: releasesGet } = await import('../src/routes/api/releases/+server');

      invalidateHeroDiscoveryCache();
      invalidateTrendingCache();

      const normalHome = await loadHomePage(
        {
          locals: { user: { id: userId, email: 'reader@example.invalid' } },
          setHeaders: vi.fn(),
          url: new URL('https://projectnox.org/?fresh=1'),
          platform: { env }
        },
        'NORMAL'
      );

      const adultHome = await loadHomePage(
        {
          locals: { user: { id: userId, email: 'reader@example.invalid' } },
          setHeaders: vi.fn(),
          url: new URL('https://projectnox.org/adulto?fresh=1'),
          platform: { env }
        },
        'ADULT'
      );

      // 1. Carrossel independente
      expect(normalHome.featuredList.length).toBe(6);
      expect(normalHome.featuredList.every((w: any) => !isAdultWork(w))).toBe(true);
      expect(adultHome.featuredList.length).toBe(8);
      expect(adultHome.featuredList.every((w: any) => isAdultWork(w))).toBe(true);

      // 2. Continuar lendo separado: 5 normais vs 8 adultas
      expect(normalHome.recent).toHaveLength(5);
      expect(normalHome.recent.every((r: any) => r.workSlug.startsWith('normal-work-'))).toBe(true);
      expect(adultHome.recent).toHaveLength(8);
      expect(adultHome.recent.every((r: any) => r.workSlug.startsWith('adult-work-'))).toBe(true);

      // Caminho warm-cache autenticado mantém separação
      const normalWarm = await loadHomePage(
        {
          locals: { user: { id: userId, email: 'reader@example.invalid' } },
          setHeaders: vi.fn(),
          url: new URL('https://projectnox.org/'),
          platform: { env }
        },
        'NORMAL'
      );
      const adultWarm = await loadHomePage(
        {
          locals: { user: { id: userId, email: 'reader@example.invalid' } },
          setHeaders: vi.fn(),
          url: new URL('https://projectnox.org/adulto'),
          platform: { env }
        },
        'ADULT'
      );
      expect(normalWarm.recent).toHaveLength(5);
      expect(adultWarm.recent).toHaveLength(8);
      expect(normalWarm.works.every((w: any) => w.slug.startsWith('normal-work-'))).toBe(true);
      expect(adultWarm.works.every((w: any) => w.slug.startsWith('adult-work-'))).toBe(true);

      // 3. Novas Obras + paginação SQL real (offset/limit)
      expect(normalHome.works.map((w: any) => w.slug)).toHaveLength(6);
      expect(adultHome.works.map((w: any) => w.slug)).toHaveLength(8);

      const adultWorksPage1 = await (
        await worksGet({
          url: new URL('https://projectnox.org/api/works?sort=latest&mode=adult&limit=3&offset=0&include_total=false'),
          locals: {},
          cookies: { get: () => 'ADULT' },
          platform: { env }
        })
      ).json();
      const adultWorksPage2 = await (
        await worksGet({
          url: new URL('https://projectnox.org/api/works?sort=latest&mode=adult&limit=3&offset=3&include_total=false'),
          locals: {},
          cookies: { get: () => 'ADULT' },
          platform: { env }
        })
      ).json();
      expect(adultWorksPage1.works).toHaveLength(3);
      expect(adultWorksPage2.works).toHaveLength(3);
      expect(adultWorksPage1.hasMore).toBe(true);
      expect([...adultWorksPage1.works, ...adultWorksPage2.works].every((w: any) => w.slug.startsWith('adult-work-'))).toBe(true);

      // 4. Em alta independente (week/month/total)
      expect(normalHome.mostReadWorks.every((w: any) => w.slug.startsWith('normal-work-'))).toBe(true);
      expect(adultHome.mostReadWorks.every((w: any) => w.slug.startsWith('adult-work-'))).toBe(true);

      for (const period of ['week', 'month', 'total']) {
        const res = await trendingGet({
          url: new URL(`https://projectnox.org/api/trending?period=${period}&mode=adult`),
          locals: {},
          cookies: { get: () => 'ADULT' },
          platform: { env }
        });
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.works).toHaveLength(8);
        expect(body.works.every((w: any) => w.slug.startsWith('adult-work-'))).toBe(true);
      }

      // 5. Lançamentos independentes
      expect(normalHome.recentReleases.every((r: any) => r.workSlug.startsWith('normal-work-'))).toBe(true);
      expect(adultHome.recentReleases.every((r: any) => r.workSlug.startsWith('adult-work-'))).toBe(true);

      const adultReleasesRes = await releasesGet({
        url: new URL('https://projectnox.org/api/releases?mode=adult&limit=10'),
        locals: {},
        cookies: { get: () => 'ADULT' },
        platform: { env },
        setHeaders: vi.fn()
      });
      const adultReleasesBody = await adultReleasesRes.json();
      expect(adultReleasesRes.status).toBe(200);
      expect(adultReleasesBody.releases.every((r: any) => r.workSlug.startsWith('adult-work-'))).toBe(true);

      // 6. Segurança: endpoints adultos bloqueiam UNKNOWN / MINOR (403)
      for (const cookieVal of [undefined, 'MINOR']) {
        const cookiesMock = { get: () => cookieVal };
        for (const call of [
          heroGet({ url: new URL('https://projectnox.org/api/hero?mode=adult'), locals: {}, cookies: cookiesMock, platform: { env } }),
          trendingGet({ url: new URL('https://projectnox.org/api/trending?mode=adult'), locals: {}, cookies: cookiesMock, platform: { env } }),
          worksGet({ url: new URL('https://projectnox.org/api/works?mode=adult'), locals: {}, cookies: cookiesMock, platform: { env } }),
          releasesGet({ url: new URL('https://projectnox.org/api/releases?mode=adult'), locals: {}, cookies: cookiesMock, platform: { env }, setHeaders: vi.fn() })
        ]) {
          const blocked = await call;
          expect(blocked.status).toBe(403);
          expect(blocked.headers.get('cache-control')).toContain('no-store');
        }
      }

      // 7. Hero empty/failure fallback nunca vaza modo oposto
      await db.exec(`DELETE FROM public.works WHERE content_rating = 'ADULT_18' OR age_rating >= 18 OR id = '50000000-0000-4000-8000-000000000008';`);
      invalidateHeroDiscoveryCache('ADULT');
      await db.query(`DELETE FROM public.hero_discovery_selection WHERE adult_allowed = true;`);
      const emptyAdultHero = await getHeroDiscovery(env, { mode: 'ADULT' });
      expect(emptyAdultHero).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it('enforces age gate on /adulto even if MINOR user tries to spoof cookie, and keeps / normal-only for ADULT', async () => {
    vi.doMock('$lib/server/yugabyte', () => ({
      executeYugabyteSql: vi.fn().mockResolvedValue({ rows: [{ age_status: 'MINOR' }], rowCount: 1 })
    }));
    const loadHomeMock = vi.fn().mockResolvedValue({
      mode: 'ADULT',
      accessDenied: false,
      accessReason: null,
      works: [],
      featuredList: [],
      recentReleases: [],
      mostReadWorks: [],
      recent: [],
      loadError: false,
      isStale: false
    });
    vi.doMock('$lib/server/home-loader', () => ({ loadHomePage: loadHomeMock }));

    const { load: loadAdult } = await import('../src/routes/adulto/+page.server');
    const { load: loadNormal } = await import('../src/routes/+page.server');

    // Visitante UNKNOWN bloqueado sem consulta
    const setHeadersUnknown = vi.fn();
    const resUnknown = await loadAdult({
      locals: { user: null },
      cookies: { get: () => undefined },
      platform: { env: {} },
      setHeaders: setHeadersUnknown
    });
    expect(resUnknown.accessDenied).toBe(true);
    expect(resUnknown.accessReason).toBe('UNKNOWN');
    expect(resUnknown.works).toEqual([]);
    expect(resUnknown.featuredList).toEqual([]);
    expect(loadHomeMock).not.toHaveBeenCalled();
    expect(setHeadersUnknown).toHaveBeenCalledWith(
      expect.objectContaining({ 'cache-control': 'private, no-cache, no-store, must-revalidate' })
    );

    // Usuário autenticado MINOR no banco não consegue burlar com cookie ADULT
    const resMinorSpoof = await loadAdult({
      locals: { user: { id: 'minor-user-1' } },
      cookies: { get: () => 'ADULT' },
      platform: { env: {} },
      setHeaders: vi.fn()
    });
    expect(resMinorSpoof.accessDenied).toBe(true);
    expect(resMinorSpoof.accessReason).toBe('MINOR');
    expect(loadHomeMock).not.toHaveBeenCalled();

    // Home normal sempre chama loadHomePage(..., 'NORMAL'), mesmo se visitante for ADULT
    await loadNormal({
      locals: { user: null },
      cookies: { get: () => 'ADULT' },
      platform: { env: {} },
      setHeaders: vi.fn()
    });
    expect(loadHomeMock).toHaveBeenCalledWith(expect.anything(), 'NORMAL');
  });
});

describe('edge cache protection, layout navigation, and responsive CSS contracts', () => {
  it('excludes /adulto from worker shared edge cache and marks it private + noindex', () => {
    const hooks = read('src/hooks.server.ts');
    const wrapper = read('src/worker-wrapper.js');
    const patcher = read('scripts/patch-worker-runtime.mjs');

    expect(hooks).toContain("event.url.pathname === '/adulto'");
    expect(hooks).toContain("event.url.pathname.startsWith('/adulto/')");
    expect(hooks).toContain("'noindex, nofollow, noarchive'");
    expect(wrapper).toContain("p === '/adulto' || p.startsWith('/adulto/')");
    expect(patcher).toContain("p === '/adulto' || p.startsWith('/adulto/')");
  });

  it('places Adulto directly after Início in desktop and mobile navigation with 6-column responsive grid', () => {
    const layout = read('src/routes/+layout.svelte');
    const css = read('src/app.css');

    const desktopNav = layout.slice(layout.indexOf('<nav class="desktop-nav"'), layout.indexOf('</nav>', layout.indexOf('<nav class="desktop-nav"')));
    const mobileNav = layout.slice(layout.indexOf('<nav class="mobile-bottom"'), layout.indexOf('</nav>', layout.indexOf('<nav class="mobile-bottom"')));

    for (const nav of [desktopNav, mobileNav]) {
      const iInicio = nav.indexOf('href="/"');
      const iAdulto = nav.indexOf('href="/adulto"');
      const iCatalogo = nav.indexOf('href="/catalogo"');
      const iRanking = nav.indexOf('href="/ranking"');
      const iScans = nav.indexOf('href="/scans"');
      const iLoja = nav.indexOf('href="/loja"');
      expect(iInicio).toBeGreaterThan(-1);
      expect(iAdulto).toBeGreaterThan(iInicio);
      expect(iCatalogo).toBeGreaterThan(iAdulto);
      expect(iRanking).toBeGreaterThan(iCatalogo);
      expect(iScans).toBeGreaterThan(iRanking);
      expect(iLoja).toBeGreaterThan(iScans);
    }

    expect(css).toContain('grid-template-columns: repeat(6, minmax(0, 1fr))');
    expect(css).toContain('@media (max-width: 360px)');
  });

  it('detects production adult tags (pornhwa, bdsm, netorare, sem-censura) over GENERAL + age_rating 12', () => {
    for (const slug of ['pornhwa', 'bdsm', 'netorare', 'sem-censura', 'com-censura', 'violencia-sexual', 'sex-toys']) {
      expect(
        classifyWorkAudience({
          content_rating: 'GENERAL',
          age_rating: 12,
          tags: [{ slug, name: slug }]
        })
      ).toBe('ADULT');
      expect(isAdultTag({ slug, name: slug })).toBe(true);
    }

    expect(
      classifyWorkAudience({
        content_rating: 'GENERAL',
        age_rating: 12,
        tags: [{ slug: 'ecchi', name: 'Ecchi' }, { slug: 'yaoi', name: 'Yaoi' }]
      })
    ).toBe('NORMAL');
  });

  it('clears both NORMAL and ADULT caches when invalidateHomePublicCache() is called with no arguments (PR #180 compat)', () => {
    const samplePayload = { timestamp: Date.now(), works: [{ id: 'w1' }], recentReleases: [], mostReadWorks: [] };
    writeHomePublicCache(samplePayload, 'NORMAL');
    writeHomePublicCache(samplePayload, 'ADULT');

    invalidateHomePublicCache();

    expect(readHomePublicCache('NORMAL')).toBeNull();
    expect(readHomePublicCache('ADULT')).toBeNull();
  });

  it('preserves PR #180 chapterReaderHref null-route protection in home-loader continueReading', () => {
    const homeLoader = read('src/lib/server/home-loader.ts');
    const homeView = read('src/lib/components/HomePageView.svelte');

    expect(homeLoader).toContain('chapterReaderHref');
    expect(homeLoader).not.toContain('destinationUrl: `/ler/${ch.id}`');
    expect(homeLoader).not.toContain('destinationUrl: `/ler/${nextCh.id}`');
    expect(homeView).toContain('resolveCoverUrl(item.coverId, item.workSlug, item.workId, \'thumb\')');
  });

  it('removes the +18 pill from Adulto nav items (desktop and mobile) while keeping 6-item order and standardized titles', () => {
    const layout = read('src/routes/+layout.svelte');
    const errorPage = read('src/routes/+error.svelte');
    const homeView = read('src/lib/components/HomePageView.svelte');
    const catalogo = read('src/routes/catalogo/+page.svelte');
    const ranking = read('src/routes/ranking/+page.svelte');
    const scans = read('src/routes/scans/+page.svelte');
    const loja = read('src/routes/loja/+page.svelte');

    const desktopNav = layout.slice(layout.indexOf('<nav class="desktop-nav"'), layout.indexOf('</nav>', layout.indexOf('<nav class="desktop-nav"')));
    const mobileNav = layout.slice(layout.indexOf('<nav class="mobile-bottom"'), layout.indexOf('</nav>', layout.indexOf('<nav class="mobile-bottom"')));

    for (const nav of [desktopNav, mobileNav]) {
      expect(nav).not.toContain('nav-age-pill');
      expect(nav).not.toContain('+18');
      expect(nav).not.toContain('18+');
      expect(nav).toContain('<span>Adulto</span>');
    }

    // +layout.svelte must not declare a competing <title> so Svelte 5 bind: subsume() pages like /obra/[slug] keep their own SSR <title>.
    expect(layout).not.toContain('<title');
    expect(errorPage).toContain('<title>{page.status === 404 ? \'Página não encontrada | Project Nox\' : \'Project Nox\'}</title>');
    expect(homeView).toContain('<title>Início | Project Nox</title>');
    expect(homeView).toContain('<title>Adulto | Project Nox</title>');
    expect(homeView).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(catalogo).toContain('<title>Catálogo | Project Nox</title>');
    expect(ranking).toContain('<title>Ranking | Project Nox</title>');
    expect(scans).toContain('<title>Scans | Project Nox</title>');
    expect(loja).toContain('<title>Loja | Project Nox</title>');

    for (const src of [errorPage, homeView, catalogo, ranking, scans, loja]) {
      const titles = [...src.matchAll(/<title[^>]*>([\s\S]*?)<\/title>/g)].map((m) => m[1]);
      expect(titles.length).toBeGreaterThan(0);
      for (const t of titles) {
        expect(t).not.toContain('—');
      }
    }
  });
});
