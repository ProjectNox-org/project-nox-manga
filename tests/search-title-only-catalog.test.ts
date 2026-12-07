import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$env/dynamic/public', () => ({ env: {} }));

const pgHolder = vi.hoisted(() => ({
  db: null as PGlite | null
}));

vi.mock('pg', () => {
  class MockClient {
    connect = vi.fn().mockResolvedValue(undefined);
    query = async (sql: string, params: any[] = []) => {
      if (!pgHolder.db) throw new Error('PGlite not initialized');
      return pgHolder.db.query(sql, params);
    };
    release = vi.fn();
    end = vi.fn().mockResolvedValue(undefined);
    on = vi.fn();
  }
  class MockPool {
    query = async (sql: string, params: any[] = []) => {
      if (!pgHolder.db) throw new Error('PGlite not initialized');
      return pgHolder.db.query(sql, params);
    };
    connect = vi.fn(async () => new MockClient());
    end = vi.fn().mockResolvedValue(undefined);
    on = vi.fn();
  }
  return { Client: MockClient, Pool: MockPool };
});

import {
  fetchCatalogFromPostgres,
  invalidatePostgresLkgPrefix
} from '../src/lib/server/postgres';
import { GET as worksGet } from '../src/routes/api/works/+server';
import { GET as tagsGet } from '../src/routes/api/catalog/tags/+server';
import { load as catalogoLoad } from '../src/routes/catalogo/+page.server';
import catalogNoxApi from '../services/nox-api/catalog.js';

const FAKE_ENV = { HYPERDRIVE: { connectionString: 'postgres://pglite-test' } };

function makeCookies(values: Record<string, string> = {}) {
  return {
    get: (name: string) => values[name]
  };
}

describe('Wave 2A: Title-Only Search, Adult Opt-In Default OFF, New Filters & Typo Suggestions', () => {
  let db: PGlite;

  beforeAll(async () => {
    db = new PGlite({ extensions: { pg_trgm } });
    pgHolder.db = db;

    await db.exec(`
      CREATE EXTENSION IF NOT EXISTS pg_trgm;

      CREATE TABLE public.members (
        id uuid PRIMARY KEY,
        age_status text
      );

      CREATE TABLE public.api_session (
        token text PRIMARY KEY,
        user_id uuid NOT NULL REFERENCES public.members(id) ON DELETE CASCADE,
        expires_at timestamptz NOT NULL
      );

      CREATE TABLE public.works (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        slug text NOT NULL UNIQUE,
        title text NOT NULL,
        aliases text[] NOT NULL DEFAULT ARRAY[]::text[],
        synopsis text NOT NULL DEFAULT '',
        description text NOT NULL DEFAULT '',
        author text NOT NULL DEFAULT '',
        artist text NOT NULL DEFAULT '',
        kind text NOT NULL DEFAULT 'MANHWA',
        status text NOT NULL DEFAULT 'ONGOING',
        year integer,
        age_rating integer NOT NULL DEFAULT 12,
        published boolean NOT NULL DEFAULT true,
        featured boolean NOT NULL DEFAULT false,
        cover_id uuid,
        content_rating text NOT NULL DEFAULT 'GENERAL',
        views_total integer NOT NULL DEFAULT 0,
        first_published_at timestamptz NOT NULL DEFAULT now(),
        latest_chapter_published_at timestamptz,
        search_text text NOT NULL DEFAULT '',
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

      CREATE TABLE public.catalog_filter_tags (
        id uuid PRIMARY KEY,
        name text NOT NULL,
        slug text NOT NULL,
        kind text NOT NULL
      );

      CREATE TABLE public.chapters (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        work_id uuid NOT NULL REFERENCES public.works(id) ON DELETE CASCADE,
        number numeric,
        title text DEFAULT '',
        published_at timestamptz
      );

      CREATE INDEX works_search_idx ON public.works USING gin (title gin_trgm_ops);
      CREATE INDEX idx_works_search_text_all_trgm ON public.works USING gin (search_text gin_trgm_ops);
    `);

    const migrationSql = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/20261207200000_search_title_only_trigger_sync.sql'),
      'utf8'
    );
    await db.exec(migrationSql);

    // Tags (including adult-only tag)
    await db.exec(`
      INSERT INTO public.tags (id, name, slug, kind) VALUES
        ('10000000-0000-4000-8000-000000000001', 'Ação', 'acao', 'GENRE'),
        ('10000000-0000-4000-8000-000000000002', 'Fantasia', 'fantasia', 'GENRE'),
        ('10000000-0000-4000-8000-000000000003', 'Hentai', 'hentai', 'TAG'),
        ('10000000-0000-4000-8000-000000000004', 'Adulto (+18)', 'adulto-18', 'GENRE');

      INSERT INTO public.catalog_filter_tags (id, name, slug, kind)
      SELECT id, name, slug, kind FROM public.tags;
    `);

    await db.exec(`
      INSERT INTO public.members (id, age_status) VALUES
        ('90000000-0000-4000-8000-000000000001', 'ADULT'),
        ('90000000-0000-4000-8000-000000000002', 'MINOR');

      INSERT INTO public.api_session (token, user_id, expires_at) VALUES
        ('tok-adult', '90000000-0000-4000-8000-000000000001', now() + interval '1 day'),
        ('tok-minor', '90000000-0000-4000-8000-000000000002', now() + interval '1 day');
    `);

    // Works dataset covering all nominal search, ranking, alias, adult, year, and chapter-count scenarios
    await db.exec(`
      INSERT INTO public.works (
        id, slug, title, aliases, synopsis, description, author, artist,
        kind, status, year, age_rating, published, content_rating, views_total, updated_at
      ) VALUES
        (
          '20000000-0000-4000-8000-000000000001',
          'deus',
          'Deus',
          ARRAY['The Deity'],
          'Obra exata Deus.',
          'Descrição exata.',
          'Autor Alpha',
          'Artista Alpha',
          'MANHWA', 'ONGOING', 2024, 12, true, 'GENERAL', 500, '2026-01-10T00:00:00Z'
        ),
        (
          '20000000-0000-4000-8000-000000000002',
          'caminho-do-deus',
          'Caminho do Deus Caído',
          ARRAY[]::text[],
          'Aventura épica.',
          '',
          'Autor Beta',
          'Artista Beta',
          'MANHWA', 'COMPLETED', 2021, 14, true, 'GENERAL', 900, '2026-01-15T00:00:00Z'
        ),
        (
          '20000000-0000-4000-8000-000000000003',
          'adeus-mundo',
          'Adeus, Mundo Cruel',
          ARRAY[]::text[],
          'Drama melancólico.',
          '',
          'Autor Gamma',
          'Artista Gamma',
          'MANGA', 'CANCELLED', 2019, 12, true, 'GENERAL', 1200, '2026-01-20T00:00:00Z'
        ),
        (
          '20000000-0000-4000-8000-000000000004',
          'asmodeus-chronicles',
          'Crônicas de Asmodeus',
          ARRAY[]::text[],
          'Submundo e magia.',
          '',
          'Autor Delta',
          'Artista Delta',
          'MANGA', 'HIATUS', 2020, 14, true, 'GENERAL', 1500, '2026-01-22T00:00:00Z'
        ),
        (
          '20000000-0000-4000-8000-000000000005',
          'falsa-obra-sinopse',
          'Crônicas do Vento',
          ARRAY['Wind Tales'],
          'Aqui um Deus chamado Berserk aparece na sinopse.',
          'Descrição também menciona Berserk e Deus.',
          'Berserk Deus',
          'Autor Berserk',
          'MANHUA', 'ONGOING', NULL, 12, true, 'GENERAL', 3000, '2026-01-25T00:00:00Z'
        ),
        (
          '20000000-0000-4000-8000-000000000006',
          'cala-a-boca-dragao-malvado',
          'Cala a Boca, Dragão Malvado! Eu Não Quero Mais Criar Um Filho Com Você',
          ARRAY['Shut Up, Malevolent Dragon! I Don''t Want to Raise a Child With You Anymore'],
          'Fantasia e comédia.',
          '',
          'Autor Dragão',
          'Artista Dragão',
          'MANHWA', 'ONGOING', 2023, 12, true, 'GENERAL', 800, '2026-01-12T00:00:00Z'
        ),
        (
          '20000000-0000-4000-8000-000000000007',
          'solo-leveling',
          'Solo Leveling',
          ARRAY['나 혼자만 레벨업', 'O Começo do Nível'],
          'Caçadores e portais.',
          '',
          'Chugong',
          'Dubu',
          'MANHWA', 'COMPLETED', 2018, 14, true, 'GENERAL', 5000, '2026-01-18T00:00:00Z'
        ),
        (
          '20000000-0000-4000-8000-000000000008',
          'berserk',
          'Berserk',
          ARRAY['ベルセルク'],
          'Guts luta contra apóstolos.',
          '',
          'Kentaro Miura',
          'Kentaro Miura',
          'MANGA', 'ONGOING', 1989, 16, true, 'GENERAL', 4200, '2026-01-19T00:00:00Z'
        ),
        (
          '20000000-0000-4000-8000-000000000009',
          'obra-adulta-secreta',
          'Desejo Proibido +18',
          ARRAY['Deus Secreto'],
          'Conteúdo adulto explícito.',
          '',
          'Autor Adulto',
          'Artista Adulto',
          'MANHWA', 'ONGOING', 2025, 18, true, 'ADULT_18', 2500, '2026-01-26T00:00:00Z'
        ),
        (
          '20000000-0000-4000-8000-000000000010',
          'cross-alias-trap',
          'Shut Door',
          ARRAY['Evil King'],
          'Armadilha de tokens cruzados.',
          '',
          'Autor Trap',
          'Artista Trap',
          'MANGA', 'ONGOING', 2022, 12, true, 'GENERAL', 100, '2026-01-05T00:00:00Z'
        );
    `);

    // Tag associations: normal work has 'fantasia' and 'acao', adult work has 'hentai' and 'adulto-18'
    await db.exec(`
      INSERT INTO public.work_tags (work_id, tag_id) VALUES
        ('20000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000001'),
        ('20000000-0000-4000-8000-000000000007', '10000000-0000-4000-8000-000000000001'),
        ('20000000-0000-4000-8000-000000000008', '10000000-0000-4000-8000-000000000002'),
        ('20000000-0000-4000-8000-000000000009', '10000000-0000-4000-8000-000000000003'),
        ('20000000-0000-4000-8000-000000000009', '10000000-0000-4000-8000-000000000004');
    `);

    // Chapters for chapter-count range tests:
    // work 1 ('Deus'): 5 published chapters (curta 1-20)
    // work 2 ('Caminho do Deus Caído'): 35 published chapters (media 21-80)
    // work 7 ('Solo Leveling'): 90 published chapters (longa 81+)
    await db.exec(`
      INSERT INTO public.chapters (work_id, number, published_at)
      SELECT '20000000-0000-4000-8000-000000000001', g, now() FROM generate_series(1, 5) AS g;
      INSERT INTO public.chapters (work_id, number, published_at)
      SELECT '20000000-0000-4000-8000-000000000002', g, now() FROM generate_series(1, 35) AS g;
      INSERT INTO public.chapters (work_id, number, published_at)
      SELECT '20000000-0000-4000-8000-000000000007', g, now() FROM generate_series(1, 90) AS g;
    `);
  });

  afterAll(async () => {
    await db?.close();
    pgHolder.db = null;
  });

  beforeEach(() => {
    invalidatePostgresLkgPrefix('catalog_');
    invalidatePostgresLkgPrefix('all_tags_');
    invalidatePostgresLkgPrefix('published_works_count_');
  });

  it('trigger populates search_text with title + aliases + accent/punct folded forms and excludes author/synopsis', async () => {
    const res = await db.query<{ search_text: string }>(
      `SELECT search_text FROM public.works WHERE slug = 'cala-a-boca-dragao-malvado'`
    );
    const st = res.rows[0].search_text;
    expect(st).toContain('Cala a Boca, Dragão Malvado!');
    expect(st).toContain('Shut Up, Malevolent Dragon!');
    expect(st).toContain('cala a boca dragao malvado');
    expect(st).not.toContain('Autor Dragão');
    expect(st).not.toContain('Fantasia e comédia');

    // Newly inserted work works identically via trigger
    await db.query(
      `INSERT INTO public.works (slug, title, aliases, author, synopsis, published, content_rating, age_rating)
       VALUES ('nova-obra-teste', 'Coração de Aço!', ARRAY['Steel Heart'], 'Autor Secreto', 'Sinopse secreta', true, 'GENERAL', 12)`
    );
    const created = await fetchCatalogFromPostgres({ q: 'coracao de aco' }, FAKE_ENV);
    expect(created.works.map((w) => w.slug)).toEqual(['nova-obra-teste']);
    await db.query(`DELETE FROM public.works WHERE slug = 'nova-obra-teste'`);
  });

  it('searches strictly on title + aliases + slug: never synopsis, description, author, artist, or tags', async () => {
    const berserk = await fetchCatalogFromPostgres({ q: 'Berserk' }, FAKE_ENV);
    expect(berserk.works.map((w) => w.slug)).toEqual(['berserk']);

    const deus = await fetchCatalogFromPostgres({ q: 'Deus' }, FAKE_ENV);
    const slugs = deus.works.map((w) => w.slug);
    expect(slugs).not.toContain('falsa-obra-sinopse');
    expect(slugs).not.toContain('obra-adulta-secreta');
    // Exact title 'Deus' and whole-word 'Caminho do Deus Caído' MUST rank strictly above substrings 'Adeus' / 'Asmodeus'
    expect(slugs.indexOf('deus')).toBe(0);
    expect(slugs.indexOf('caminho-do-deus')).toBeLessThan(slugs.indexOf('adeus-mundo'));
    expect(slugs.indexOf('caminho-do-deus')).toBeLessThan(slugs.indexOf('asmodeus-chronicles'));
  });

  it('handles multi-word aliases, CJK/Hangul, and rejects cross-title/alias matches', async () => {
    const shutUp = await fetchCatalogFromPostgres({ q: 'shut up' }, FAKE_ENV);
    expect(shutUp.works.map((w) => w.slug)).toEqual(['cala-a-boca-dragao-malvado']);

    const shutMalevolent = await fetchCatalogFromPostgres({ q: 'shut malevolent' }, FAKE_ENV);
    expect(shutMalevolent.works.map((w) => w.slug)).toEqual(['cala-a-boca-dragao-malvado']);

    // 'shut evil' must NOT match 'Shut Door' + alias 'Evil King' (cross-field) nor 'Shut Up, Malevolent Dragon!'
    const shutEvil = await fetchCatalogFromPostgres({ q: 'shut evil' }, FAKE_ENV);
    expect(shutEvil.works).toEqual([]);

    const solo = await fetchCatalogFromPostgres({ q: 'solo' }, FAKE_ENV);
    expect(solo.works.map((w) => w.slug)).toEqual(['solo-leveling']);

    const korean = await fetchCatalogFromPostgres({ q: '나 혼자만 레벨업' }, FAKE_ENV);
    expect(korean.works.map((w) => w.slug)).toEqual(['solo-leveling']);
  });

  it('stage-2 fallback works when search_text is stale without reading author/artist or requiring search_text IS NULL', async () => {
    // Simulate a stale search_text row (NOT NULL, empty string)
    await db.query(
      `UPDATE public.works SET search_text = '' WHERE slug = 'cala-a-boca-dragao-malvado'`
    );
    try {
      const res = await fetchCatalogFromPostgres({ q: 'dragao malvado' }, FAKE_ENV);
      expect(res.works.map((w) => w.slug)).toEqual(['cala-a-boca-dragao-malvado']);

      // Author on stale row must STILL NOT match
      const authorRes = await fetchCatalogFromPostgres({ q: 'Autor Dragão' }, FAKE_ENV);
      expect(authorRes.works).toEqual([]);
    } finally {
      await db.query(
        `UPDATE public.works SET title = title WHERE slug = 'cala-a-boca-dragao-malvado'`
      );
    }
  });

  it('returns separated pg_trgm typo suggestions without mixing them into main works or leaking adult titles', async () => {
    const typo = await fetchCatalogFromPostgres({ q: 'sollo' }, FAKE_ENV);
    expect(typo.works).toEqual([]);
    expect(typo.suggestions?.some((s) => s.slug === 'solo-leveling')).toBe(true);
    expect(typo.suggestions?.some((s) => s.slug === 'obra-adulta-secreta')).toBe(false);

    // Adult-like typo must not leak adult title when includeAdult is false
    const adultTypo = await fetchCatalogFromPostgres({ q: 'Desejo Proibido' }, FAKE_ENV);
    expect(adultTypo.works).toEqual([]);
    expect(adultTypo.suggestions || []).toEqual([]);
  });

  it('enforces Adult Opt-In Default OFF across catalog, /api/works, /api/catalog/tags, /catalogo SSR, and nox-api catalog.js', async () => {
    // 1. Default fetchCatalogFromPostgres excludes adult works
    const defaultCat = await fetchCatalogFromPostgres({ limit: 50 }, FAKE_ENV);
    expect(defaultCat.works.some((w) => w.slug === 'obra-adulta-secreta')).toBe(false);

    // 2. Explicit includeAdult: true returns normal + adult
    const adultCat = await fetchCatalogFromPostgres({ limit: 50, includeAdult: true }, FAKE_ENV);
    expect(adultCat.works.some((w) => w.slug === 'obra-adulta-secreta')).toBe(true);

    // 3. Default /api/catalog/tags excludes adult tags; ?adult=1 requires ADULT status
    const defaultTagsRes = await tagsGet({
      url: new URL('https://nox.test/api/catalog/tags'),
      locals: {},
      cookies: makeCookies(),
      platform: { env: FAKE_ENV },
      setHeaders: vi.fn()
    } as any);
    const defaultTagsBody = await defaultTagsRes.json();
    expect(defaultTagsBody.tags.map((t: any) => t.slug)).not.toContain('hentai');
    expect(defaultTagsBody.tags.map((t: any) => t.slug)).not.toContain('adulto-18');

    const adultTagsRes = await tagsGet({
      url: new URL('https://nox.test/api/catalog/tags?adult=1'),
      locals: {},
      cookies: makeCookies({ 'nox-age-status': 'ADULT' }),
      platform: { env: FAKE_ENV },
      setHeaders: vi.fn()
    } as any);
    const adultTagsBody = await adultTagsRes.json();
    expect(adultTagsBody.tags.map((t: any) => t.slug)).toContain('hentai');

    // 4. /api/works excludes adult by default, rejects unauthorized ?adult=1 with 403, and allows authorized ?adult=1 privately
    const worksDefault = await worksGet({
      url: new URL('https://nox.test/api/works?q=Deus&limit=20'),
      locals: {},
      cookies: makeCookies(),
      platform: { env: FAKE_ENV }
    } as any);
    const worksDefaultJson = await worksDefault.json();
    expect(worksDefaultJson.works.some((w: any) => w.slug === 'obra-adulta-secreta')).toBe(false);

    const worksDenied = await worksGet({
      url: new URL('https://nox.test/api/works?adult=1'),
      locals: {},
      cookies: makeCookies({ 'nox-age-status': 'MINOR' }),
      platform: { env: FAKE_ENV }
    } as any);
    expect(worksDenied.status).toBe(403);
    expect((await worksDenied.json()).ageGateRequired).toBe(true);

    const worksAllowed = await worksGet({
      url: new URL('https://nox.test/api/works?q=Deus&adult=1&limit=20'),
      locals: {},
      cookies: makeCookies({ 'nox-age-status': 'ADULT' }),
      platform: { env: FAKE_ENV }
    } as any);
    expect(worksAllowed.status).toBe(200);
    expect(worksAllowed.headers.get('cache-control')).toContain('private');
    expect((await worksAllowed.json()).works.some((w: any) => w.slug === 'obra-adulta-secreta')).toBe(true);

    // 5. /catalogo SSR segregates normal vs adult caches and never leaks adult works into normal requests
    const ssrAdult = await catalogoLoad({
      locals: {},
      cookies: makeCookies({ 'nox-age-status': 'ADULT' }),
      url: new URL('https://nox.test/catalogo?adult=1'),
      platform: { env: FAKE_ENV },
      setHeaders: vi.fn()
    } as any);
    expect(ssrAdult.adultOptIn).toBe(true);
    expect(ssrAdult.works.some((w: any) => w.slug === 'obra-adulta-secreta')).toBe(true);

    const ssrNormal = await catalogoLoad({
      locals: {},
      cookies: makeCookies({ 'nox-age-status': 'ADULT' }),
      url: new URL('https://nox.test/catalogo'),
      platform: { env: FAKE_ENV },
      setHeaders: vi.fn()
    } as any);
    expect(ssrNormal.adultOptIn).toBe(false);
    expect(ssrNormal.works.some((w: any) => w.slug === 'obra-adulta-secreta')).toBe(false);

    // 6. services/nox-api/catalog.js excludes adult works by default and allows only with authorized adult session
    const routes: Record<string, any> = {};
    await catalogNoxApi(
      { get: (p: string, optsOrH: any, h?: any) => (routes[p] = typeof optsOrH === 'function' ? optsOrH : h) },
      db
    );
    const noxDefault = await routes['/api/obras']({ query: { q: 'Deus' }, cookies: {} }, { header: vi.fn() });
    expect(noxDefault.itens.some((w: any) => w.slug === 'obra-adulta-secreta')).toBe(false);

    const noxMinor = await routes['/api/obras'](
      { query: { q: 'Deus', adult: '1' }, cookies: { 'nox-auth-token': 'tok-minor' } },
      { header: vi.fn() }
    );
    expect(noxMinor.itens.some((w: any) => w.slug === 'obra-adulta-secreta')).toBe(false);

    const noxAdult = await routes['/api/obras'](
      { query: { q: 'Deus', adult: '1' }, cookies: { 'nox-auth-token': 'tok-adult' } },
      { header: vi.fn() }
    );
    expect(noxAdult.itens.some((w: any) => w.slug === 'obra-adulta-secreta')).toBe(true);
  });

  it('supports publication date sorting (pub_desc/pub_asc with NULLS LAST), year range, chapter ranges, and CANCELLED status', async () => {
    const pubDesc = await fetchCatalogFromPostgres({ sort: 'pub_desc', limit: 20 }, FAKE_ENV);
    const yearsDesc = pubDesc.works.map((w) => w.year);
    expect(yearsDesc[0]).toBe(2024);
    expect(yearsDesc[yearsDesc.length - 1]).toBeNull();

    const pubAsc = await fetchCatalogFromPostgres({ sort: 'pub_asc', limit: 20 }, FAKE_ENV);
    const yearsAsc = pubAsc.works.map((w) => w.year);
    expect(yearsAsc[0]).toBe(1989);
    expect(yearsAsc[yearsAsc.length - 1]).toBeNull();

    const yearRange = await fetchCatalogFromPostgres({ yearMin: 2020, yearMax: 2023 }, FAKE_ENV);
    expect(yearRange.works.every((w) => w.year !== null && w.year >= 2020 && w.year <= 2023)).toBe(true);
    expect(yearRange.works.map((w) => w.slug)).toContain('cala-a-boca-dragao-malvado');

    const curta = await fetchCatalogFromPostgres({ chaptersRange: 'curta' }, FAKE_ENV);
    expect(curta.works.map((w) => w.slug)).toEqual(['deus']);

    const media = await fetchCatalogFromPostgres({ chaptersRange: 'media' }, FAKE_ENV);
    expect(media.works.map((w) => w.slug)).toEqual(['caminho-do-deus']);

    const longa = await fetchCatalogFromPostgres({ chaptersRange: 'longa' }, FAKE_ENV);
    expect(longa.works.map((w) => w.slug)).toEqual(['solo-leveling']);

    const cancelled = await fetchCatalogFromPostgres({ status: 'CANCELLED' }, FAKE_ENV);
    expect(cancelled.works.map((w) => w.slug)).toEqual(['adeus-mundo']);
  });

  it('verifies UI contracts in src/routes/catalogo/+page.svelte', () => {
    const svelteSrc = readFileSync(resolve(process.cwd(), 'src/routes/catalogo/+page.svelte'), 'utf8');
    expect(svelteSrc).toContain('Buscar por título ou título alternativo…');
    expect(svelteSrc).toContain("'CANCELLED'");
    expect(svelteSrc).toContain('pub_desc');
    expect(svelteSrc).toContain('pub_asc');
    expect(svelteSrc).toContain('caps_faixa');
    expect(svelteSrc).toContain('ano_min');
    expect(svelteSrc).toContain('ano_max');
    expect(svelteSrc).toContain('AbortController');
    expect(svelteSrc).toContain('oncompositionstart');
    expect(svelteSrc).toContain('oncompositionend');
    expect(svelteSrc).toContain('Você quis dizer:');
    expect(svelteSrc).toContain('Incluir +18');
  });
});
