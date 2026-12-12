import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import crypto from 'node:crypto';
import net from 'node:net';
import { GET as getCapabilities } from '../src/routes/api/mihon/v1/capabilities/+server';
import { POST as postDeviceAuth } from '../src/routes/api/mihon/v1/auth/device/+server';
import { POST as postTokenExchange } from '../src/routes/api/mihon/v1/auth/token/+server';
import { POST as postTokenRefresh } from '../src/routes/api/mihon/v1/auth/refresh/+server';
import { POST as postTokenRevoke } from '../src/routes/api/mihon/v1/auth/revoke/+server';
import { GET as getMe } from '../src/routes/api/mihon/v1/me/+server';
import { GET as getRanking } from '../src/routes/api/mihon/v1/ranking/+server';
import { GET as getTags } from '../src/routes/api/mihon/v1/tags/+server';
import { GET as getCatalog } from '../src/routes/api/mihon/v1/catalog/+server';
import { GET as getReleases } from '../src/routes/api/mihon/v1/releases/+server';
import { GET as getWork } from '../src/routes/api/mihon/v1/work/[slug]/+server';
import { GET as getPages } from '../src/routes/api/mihon/v1/chapter/[id]/pages/+server';
import { GET as getV1Progress, POST as postV1Progress } from '../src/routes/api/mihon/v1/progress/+server';
import { GET as getV1History, DELETE as deleteV1History } from '../src/routes/api/mihon/v1/history/+server';
import { GET as getV1Library, POST as postV1Library } from '../src/routes/api/mihon/v1/library/+server';
import { GET as getV1Achievements } from '../src/routes/api/mihon/v1/achievements/+server';
import { GET as getV1Sessions, DELETE as deleteV1Session } from '../src/routes/api/mihon/v1/sessions/+server';
import { POST as postLegacyProgress } from '../src/routes/api/mihon/progress/+server';
import { POST as postReadingStart } from '../src/routes/api/mihon/v1/reading/session/start/+server';
import { POST as postReadingHeartbeat } from '../src/routes/api/mihon/v1/reading/session/heartbeat/+server';
import { POST as postReadingComplete } from '../src/routes/api/mihon/v1/reading/session/complete/+server';
import { decideDeviceAuthByUserCode } from '../src/lib/server/mihon-auth';
import { hashToken, invalidateMihonTokenCache } from '../src/lib/server/mihon';

const LOCAL_DB_URL = 'postgresql://nox_dev:nox_dev_local@127.0.0.1:54329/project_nox_dev';

async function probeLocalPostgres(): Promise<boolean> {
  if (process.env.REQUIRE_PG_INTEGRATION === '1') return true;
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: 54329 });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

const HAS_LOCAL_PG = await probeLocalPostgres();

function createMemoryKv() {
  const store = new Map<string, string>();
  return {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
}

const IDS = {
  userAdult: 'a1000000-0000-4000-8000-000000000001',
  userMinor: 'a1000000-0000-4000-8000-000000000002',
  userUnknown: 'a1000000-0000-4000-8000-000000000003',
  userSuspended: 'a1000000-0000-4000-8000-000000000004',
  userOther: 'a1000000-0000-4000-8000-000000000005',
  avatarMedia: 'b1000000-0000-4000-8000-000000000001',
  bannerMedia: 'b1000000-0000-4000-8000-000000000002',
  coverSafe: 'b1000000-0000-4000-8000-000000000003',
  coverAdult: 'b1000000-0000-4000-8000-000000000004',
  page1: 'b1000000-0000-4000-8000-000000000011',
  page2: 'b1000000-0000-4000-8000-000000000012',
  pageAdult1: 'b1000000-0000-4000-8000-000000000013',
  workSafe: 'c1000000-0000-4000-8000-000000000001',
  workAdult: 'c1000000-0000-4000-8000-000000000002',
  workUnpublished: 'c1000000-0000-4000-8000-000000000003',
  chSafe1: 'd1000000-0000-4000-8000-000000000001',
  chSafeDec: 'd1000000-0000-4000-8000-000000000002',
  chSafePrologue: 'd1000000-0000-4000-8000-000000000003',
  chAdult1: 'd1000000-0000-4000-8000-000000000004',
  scan1: 'e1000000-0000-4000-8000-000000000001',
  tagAction: 'f1000000-0000-4000-8000-000000000001',
  tagHentai: 'f1000000-0000-4000-8000-000000000002',
  ach1: '01000000-0000-4000-8000-000000000001',
  seasonId: 'season-test-mihon-v1',
};

function makePkce() {
  const verifier = crypto.randomBytes(36).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function makeEvent(urlStr: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, platformEnv?: any) {
  const req = new Request(urlStr, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return {
    request: req,
    url: new URL(urlStr),
    platform: { env: platformEnv },
    getClientAddress: () => '127.0.0.1',
    params: {},
  };
}

describe.runIf(HAS_LOCAL_PG)('Project Nox Mihon v1 End-to-End Integration & Antifraud (Real PostgreSQL)', () => {
  let db!: pg.Client;
  const kv = createMemoryKv();
  const platformEnv = {
    HYPERDRIVE: { connectionString: LOCAL_DB_URL },
    KV_CACHE: kv,
    PUBLIC_SITE_URL: 'https://projectnox.org',
  };

  let adultToken = '';
  let adultRefreshToken = '';
  let minorToken = '';
  let unknownToken = '';
  let suspendedToken = '';
  let otherAdultToken = '';
  let noxAppToken = '';

  beforeAll(async () => {
    const client = new pg.Client({ connectionString: LOCAL_DB_URL, connectionTimeoutMillis: 2000 });
    await client.connect();
    db = client;

    // Cleanup any leftover fixtures from prior interrupted runs
    await cleanupFixtures(db);

    const users = [
      { id: IDS.userAdult, username: 'nox_adult_test', display: 'Nox Adult Tester', xp: 300, seasonXp: 300, age: 'ADULT' },
      { id: IDS.userMinor, username: 'nox_minor_test', display: 'Nox Minor Tester', xp: 100, seasonXp: 100, age: 'MINOR' },
      { id: IDS.userUnknown, username: 'nox_unknown_test', display: 'Nox Unknown Tester', xp: 50, seasonXp: 50, age: 'UNKNOWN' },
      { id: IDS.userSuspended, username: 'nox_suspended_test', display: 'Nox Suspended Tester', xp: 9999, seasonXp: 9999, age: 'ADULT' },
      { id: IDS.userOther, username: 'nox_other_test', display: 'Nox Other Adult', xp: 600, seasonXp: 600, age: 'ADULT' },
    ];

    for (const u of users) {
      await db.query(
        `INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data, raw_app_meta_data)
         VALUES ($1, $2, 'hash', now(), $3::jsonb, '{"provider":"email"}'::jsonb)
         ON CONFLICT (id) DO NOTHING;`,
        [u.id, `${u.username}@example.invalid`, JSON.stringify({ username: u.username, display_name: u.display })],
      );
      await db.query(
        `INSERT INTO public.members (id, username, display_name, bio, xp, season_xp, lifetime_xp, age_status, blur_nsfw, is_test)
         VALUES ($1, $2, $3, 'Conta de teste integrada Mihon v1', $4, $5, $4, $6, false, false)
         ON CONFLICT (id) DO UPDATE
           SET display_name = EXCLUDED.display_name,
               xp = EXCLUDED.xp,
               season_xp = EXCLUDED.season_xp,
               lifetime_xp = EXCLUDED.lifetime_xp,
               age_status = EXCLUDED.age_status,
               blur_nsfw = EXCLUDED.blur_nsfw,
               is_test = false;`,
        [u.id, u.username, u.display, u.xp, u.seasonXp, u.age],
      );
      await db.query(
        `INSERT INTO public.access_roles (user_id, role, suspended)
         VALUES ($1, 'USER', $2)
         ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, suspended = EXCLUDED.suspended;`,
        [u.id, u.id === IDS.userSuspended],
      );
    }

    // Media fixtures
    const medias = [
      { id: IDS.avatarMedia, mime: 'image/png', purpose: 'avatar', sha: 'a'.repeat(64) },
      { id: IDS.bannerMedia, mime: 'image/webp', purpose: 'profile_banner', sha: 'b'.repeat(64) },
      { id: IDS.coverSafe, mime: 'image/jpeg', purpose: 'editorial', sha: 'c'.repeat(64) },
      { id: IDS.coverAdult, mime: 'image/jpeg', purpose: 'editorial', sha: 'd'.repeat(64) },
      { id: IDS.page1, mime: 'image/webp', purpose: 'scan_chapter', sha: 'e'.repeat(64) },
      { id: IDS.page2, mime: 'image/gif', purpose: 'scan_chapter', sha: 'f'.repeat(64) },
      { id: IDS.pageAdult1, mime: 'image/jpeg', purpose: 'scan_chapter', sha: '1'.repeat(64) },
    ];
    for (const m of medias) {
      await db.query(
        `INSERT INTO public.media (id, provider, provider_key, mime, width, height, bytes, sha256, created_by, storage_ready, purpose, access_class, status)
         VALUES ($1::uuid, 'telegram', $2, $3, 800, 1200, 12345, $4, $5::uuid, true, $6, 'PUBLIC', 'ACTIVE')
         ON CONFLICT (id) DO UPDATE SET mime = EXCLUDED.mime, purpose = EXCLUDED.purpose, status = 'ACTIVE';`,
        [m.id, `tg_key_${m.id}`, m.mime, m.sha, IDS.userAdult, m.purpose],
      );
    }

    await db.query(
      `UPDATE public.members SET avatar_id = $1::uuid, banner_id = $2::uuid WHERE id = $3::uuid;`,
      [IDS.avatarMedia, IDS.bannerMedia, IDS.userAdult],
    );

    // Active season (deactivate others temporarily only if conflict on partial index)
    await db.query(`UPDATE public.seasons SET is_active = false WHERE is_active = true AND id <> $1;`, [IDS.seasonId]);
    await db.query(
      `INSERT INTO public.seasons (id, name, number, starts_at, ends_at, is_active)
       VALUES ($1, 'Temporada Teste Mihon', 99, now() - interval '10 days', now() + interval '80 days', true)
       ON CONFLICT (id) DO UPDATE SET is_active = true;`,
      [IDS.seasonId],
    );

    // Tags
    await db.query(
      `INSERT INTO public.tags (id, name, slug, kind) VALUES
       ($1::uuid, 'Ação Teste', 'acao-teste', 'GENRE'),
       ($2::uuid, 'Hentai', 'hentai', 'GENRE')
       ON CONFLICT (slug) DO NOTHING;`,
      [IDS.tagAction, IDS.tagHentai],
    );
    const { rows: tagRows } = await db.query(`SELECT id, slug FROM public.tags WHERE slug IN ('acao-teste', 'hentai');`);
    const tagBySlug = Object.fromEntries(tagRows.map((r) => [r.slug, r.id]));
    await db.query(
      `INSERT INTO public.catalog_filter_tags (id, name, slug, kind)
       SELECT id, name, slug, kind FROM public.tags WHERE slug IN ('acao-teste', 'hentai')
       ON CONFLICT DO NOTHING;`,
    ).catch(() => {});

    // Works
    await db.query(
      `INSERT INTO public.works (id, slug, title, aliases, synopsis, description, author, artist, kind, status, year, age_rating, content_rating, cover_id, published)
       VALUES
       ($1::uuid, 'nox-teste-seguro', 'Crônicas Seguras do Eclipse', ARRAY['Eclipse Safe Alias', 'Gesshoku Test'], 'Sinopse segura.', 'Sinopse segura.', 'Autor Nox', 'Artista Nox', 'MANHWA', 'ONGOING', 2026, 12, 'GENERAL', $2::uuid, true),
       ($3::uuid, 'nox-teste-adulto', 'Obra Restrita +18', ARRAY['Restricted Adult Alias'], 'Sinopse +18.', 'Sinopse +18.', 'Autor Adult', 'Artista Adult', 'MANGA', 'ONGOING', 2026, 18, 'ADULT_18', $4::uuid, true),
       ($5::uuid, 'nox-teste-rascunho', 'Obra Não Publicada', ARRAY[]::text[], 'Rascunho.', 'Rascunho.', 'Autor', 'Artista', 'MANGA', 'ONGOING', 2026, 12, 'GENERAL', $2::uuid, false);`,
      [IDS.workSafe, IDS.coverSafe, IDS.workAdult, IDS.coverAdult, IDS.workUnpublished],
    );

    await db.query(
      `INSERT INTO public.work_tags (work_id, tag_id) VALUES ($1::uuid, $2::uuid), ($3::uuid, $4::uuid) ON CONFLICT DO NOTHING;`,
      [IDS.workSafe, tagBySlug['acao-teste'], IDS.workAdult, tagBySlug['hentai']],
    );

    // Scan
    await db.query(
      `INSERT INTO public.scans (id, name, slug, description, status, is_official)
       VALUES ($1::uuid, 'Nox Scan Oficial', 'nox-scan-oficial-test', 'Scan teste', 'ACTIVE', true);`,
      [IDS.scan1],
    );
    await db.query(
      `INSERT INTO public.work_scans (work_id, scan_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING;`,
      [IDS.workSafe, IDS.scan1],
    );

    // Chapters (prologue, 1, decimal 1.5, plus adult chapter)
    await db.query(
      `INSERT INTO public.chapters (id, work_id, number, display_number, canonical_chapter_key, chapter_order_key, chapter_kind, title, published_at)
       VALUES
       ($1::uuid, $2::uuid, 0, 'Prólogo', '0', 0, 'PROLOGUE', 'Abertura', now() - interval '3 hours'),
       ($3::uuid, $2::uuid, 1, '1', '1', 1, 'NORMAL', 'Primeiro Passo', now() - interval '2 hours'),
       ($4::uuid, $2::uuid, 1.5, '1.5', '1.5', 1.5, 'SPECIAL', 'Interlúdio', now() - interval '1 hour'),
       ($5::uuid, $6::uuid, 1, '1', '1', 1, 'NORMAL', 'Capítulo Adulto', now() - interval '30 minutes');`,
      [IDS.chSafePrologue, IDS.workSafe, IDS.chSafe1, IDS.chSafeDec, IDS.chAdult1, IDS.workAdult],
    );

    await db.query(
      `INSERT INTO public.chapter_scans (chapter_id, scan_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING;`,
      [IDS.chSafe1, IDS.scan1],
    );

    // Pages (reverse insert order on chSafe1 to prove position sorting, includes animated GIF)
    await db.query(
      `INSERT INTO public.pages (chapter_id, position, media_id, width, height) VALUES
       ($1::uuid, 2, $2::uuid, 900, 1400),
       ($1::uuid, 1, $3::uuid, 800, 1200),
       ($4::uuid, 1, $5::uuid, 800, 1200);`,
      [IDS.chSafe1, IDS.page2, IDS.page1, IDS.chAdult1, IDS.pageAdult1],
    );

    // Direct test tokens for minor, unknown, suspended, other, and nox_app (with xp:claim)
    async function issueDirectToken(userId: string, clientKind: string, scopes: string[]) {
      const raw = `nox_mh_${crypto.randomBytes(24).toString('hex')}`;
      const hash = await hashToken(raw);
      await db.query(
        `INSERT INTO public.mihon_tokens (user_id, token_hash, token_type, device_name, client_kind, scopes, expires_at)
         VALUES ($1::uuid, $2, 'access', 'Test Harness', $3, $4::text[], now() + interval '7 days');`,
        [userId, hash, clientKind, scopes],
      );
      return raw;
    }

    minorToken = await issueDirectToken(IDS.userMinor, 'mihon_extension', ['catalog:read', 'profile:read', 'progress:sync']);
    unknownToken = await issueDirectToken(IDS.userUnknown, 'mihon_extension', ['catalog:read', 'profile:read', 'progress:sync']);
    suspendedToken = await issueDirectToken(IDS.userSuspended, 'mihon_extension', ['catalog:read', 'profile:read', 'adult:check']);
    otherAdultToken = await issueDirectToken(IDS.userOther, 'nox_app', ['catalog:read', 'profile:read', 'progress:sync', 'xp:claim']);
    noxAppToken = await issueDirectToken(IDS.userAdult, 'nox_app', ['catalog:read', 'profile:read', 'progress:sync', 'adult:check', 'xp:claim']);
  });

  afterAll(async () => {
    const client = db as pg.Client | undefined;
    if (client) {
      try {
        await cleanupFixtures(client);
      } finally {
        await client.end().catch(() => {});
      }
    }
  });

  it('completes OAuth PKCE device flow, enforces code verifier & rotation, and revokes tokens cleanly', async () => {
    const pkce = makePkce();
    const devRes = await postDeviceAuth(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/device', 'POST', {
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
        device_name: 'Motorola Edge 20 Test',
        client_kind: 'mihon_extension',
      }, {}, platformEnv),
    );
    expect(devRes.status).toBe(200);
    const devBody = await devRes.json();
    expect(devBody.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(devBody.verification_uri_complete).toContain('/mihon/autorizar?code=');

    // Pending before user approves
    const pendingRes = await postTokenExchange(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/token', 'POST', {
        device_code: devBody.device_code,
        code_verifier: pkce.verifier,
      }, {}, platformEnv),
    );
    expect(pendingRes.status).toBe(400);
    expect((await pendingRes.json()).error).toBe('authorization_pending');

    // Approve on server
    const approval = await decideDeviceAuthByUserCode(
      { userCode: devBody.user_code, userId: IDS.userAdult, decision: 'APPROVE' },
      platformEnv,
    );
    expect(approval.ok).toBe(true);

    // Wrong verifier rejected
    const badPkceRes = await postTokenExchange(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/token', 'POST', {
        device_code: devBody.device_code,
        code_verifier: makePkce().verifier,
      }, {}, platformEnv),
    );
    expect(badPkceRes.status).toBe(400);
    expect((await badPkceRes.json()).error).toBe('invalid_grant');

    // Correct verifier succeeds; extension never gets xp:claim even if requested
    const okRes = await postTokenExchange(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/token', 'POST', {
        device_code: devBody.device_code,
        code_verifier: pkce.verifier,
      }, {}, platformEnv),
    );
    expect(okRes.status).toBe(200);
    const tokenBody = await okRes.json();
    expect(tokenBody.ok).toBe(true);
    expect(tokenBody.access_token).toMatch(/^nox_mh_/);
    expect(tokenBody.refresh_token).toMatch(/^nox_mhr_/);
    expect(tokenBody.scopes).not.toContain('xp:claim');

    // Replay same device_code fails
    const replayRes = await postTokenExchange(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/token', 'POST', {
        device_code: devBody.device_code,
        code_verifier: pkce.verifier,
      }, {}, platformEnv),
    );
    expect(replayRes.status).toBe(400);

    // Refresh token rotates and invalidates old refresh token
    const refreshRes = await postTokenRefresh(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/refresh', 'POST', {
        refresh_token: tokenBody.refresh_token,
      }, {}, platformEnv),
    );
    expect(refreshRes.status).toBe(200);
    const rotated = await refreshRes.json();
    expect(rotated.access_token).not.toBe(tokenBody.access_token);
    expect(rotated.refresh_token).not.toBe(tokenBody.refresh_token);

    const oldRefreshReplay = await postTokenRefresh(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/refresh', 'POST', {
        refresh_token: tokenBody.refresh_token,
      }, {}, platformEnv),
    );
    expect(oldRefreshReplay.status).toBe(401);

    // Acquire one fresh active mihon_extension token for subsequent tests & test revoke separately
    const pkce2 = makePkce();
    const d2 = await (await postDeviceAuth(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/device', 'POST', {
        code_challenge: pkce2.challenge,
        device_name: 'Edge 20 Main',
      }, {}, platformEnv),
    )).json();
    await decideDeviceAuthByUserCode({ userCode: d2.user_code, userId: IDS.userAdult, decision: 'APPROVE' }, platformEnv);
    const t2 = await (await postTokenExchange(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/token', 'POST', {
        device_code: d2.device_code,
        code_verifier: pkce2.verifier,
      }, {}, platformEnv),
    )).json();
    adultToken = t2.access_token;
    adultRefreshToken = t2.refresh_token;

    // Revoke rotated token and prove immediate 401
    const revokeRes = await postTokenRevoke(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/revoke', 'POST', {}, {
        Authorization: `Bearer ${rotated.access_token}`,
      }, platformEnv),
    );
    expect(revokeRes.status).toBe(200);
    const afterRevokeMe = await getMe(
      makeEvent('https://projectnox.org/api/mihon/v1/me', 'GET', undefined, {
        Authorization: `Bearer ${rotated.access_token}`,
      }, platformEnv),
    );
    expect(afterRevokeMe.status).toBe(401);
  });

  it('enforces public normal catalog vs strict +18 permissions across catalog, releases, search, details, and pages', async () => {
    const capRes = await getCapabilities(makeEvent('https://projectnox.org/api/mihon/v1/capabilities', 'GET', undefined, {}, platformEnv));
    expect(capRes.status).toBe(200);
    const cap = await capRes.json();
    expect(cap.features.xp_for_mihon_extension).toBe(false);

    // Anonymous public catalog returns safe work and hides adult & unpublished works
    const anonCat = await getCatalog(makeEvent('https://projectnox.org/api/mihon/v1/catalog?mode=NORMAL&sort=views', 'GET', undefined, {}, platformEnv));
    expect(anonCat.status).toBe(200);
    expect(anonCat.headers.get('cache-control')).toContain('public');
    const anonBody = await anonCat.json();
    const slugs = anonBody.works.map((w: any) => w.slug);
    expect(slugs).toContain('nox-teste-seguro');
    expect(slugs).not.toContain('nox-teste-adulto');
    expect(slugs).not.toContain('nox-teste-rascunho');

    // Alias search works
    const aliasSearch = await getCatalog(makeEvent('https://projectnox.org/api/mihon/v1/catalog?query=Gesshoku', 'GET', undefined, {}, platformEnv));
    expect(aliasSearch.status).toBe(200);
    expect((await aliasSearch.json()).works.map((w: any) => w.slug)).toContain('nox-teste-seguro');

    // Anonymous / minor / unknown / suspended blocked from ADULT catalog, releases, work, and pages
    for (const [label, tok] of [
      ['anon', ''],
      ['minor', minorToken],
      ['unknown', unknownToken],
      ['suspended', suspendedToken],
    ]) {
      const headers: Record<string, string> = tok ? { Authorization: `Bearer ${tok}` } : {};
      const adultCat = await getCatalog(makeEvent('https://projectnox.org/api/mihon/v1/catalog?mode=ADULT', 'GET', undefined, headers, platformEnv));
      expect([401, 403], `catalog ADULT blocked for ${label}`).toContain(adultCat.status);

      const adultRel = await getReleases(makeEvent('https://projectnox.org/api/mihon/v1/releases?mode=ADULT', 'GET', undefined, headers, platformEnv));
      expect([401, 403], `releases ADULT blocked for ${label}`).toContain(adultRel.status);

      const adultWork = await getWork({
        ...makeEvent('https://projectnox.org/api/mihon/v1/work/nox-teste-adulto', 'GET', undefined, headers, platformEnv),
        params: { slug: 'nox-teste-adulto' },
      });
      expect([401, 403], `work ADULT blocked for ${label}`).toContain(adultWork.status);

      const adultPages = await getPages({
        ...makeEvent(`https://projectnox.org/api/mihon/v1/chapter/${IDS.chAdult1}/pages`, 'GET', undefined, headers, platformEnv),
        params: { id: IDS.chAdult1 },
      });
      expect([401, 403], `pages ADULT blocked for ${label}`).toContain(adultPages.status);
    }

    // Verified adult account CAN access ADULT catalog, releases, work, and pages with private no-store cache
    const adultOk = await getCatalog(
      makeEvent('https://projectnox.org/api/mihon/v1/catalog?mode=ADULT', 'GET', undefined, {
        Authorization: `Bearer ${adultToken}`,
      }, platformEnv),
    );
    expect(adultOk.status).toBe(200);
    expect(adultOk.headers.get('cache-control')).toContain('private');
    expect(adultOk.headers.get('vary')).toContain('Authorization');
    expect((await adultOk.json()).works.map((w: any) => w.slug)).toContain('nox-teste-adulto');

    // Work details returns descending chapters including decimal 1.5, prologue, and scan names + ETag 304
    const workRes = await getWork({
      ...makeEvent('https://projectnox.org/api/mihon/v1/work/nox-teste-seguro', 'GET', undefined, {}, platformEnv),
      params: { slug: 'nox-teste-seguro' },
    });
    expect(workRes.status).toBe(200);
    const workEtag = workRes.headers.get('etag')!;
    const workBody = await workRes.json();
    expect(workBody.chapters.map((c: any) => c.display_number)).toEqual(['1.5', '1', 'Prólogo']);
    expect(workBody.chapters.find((c: any) => c.id === IDS.chSafe1)?.scan_names).toContain('Nox Scan Oficial');

    const work304 = await getWork({
      ...makeEvent('https://projectnox.org/api/mihon/v1/work/nox-teste-seguro', 'GET', undefined, {
        'If-None-Match': workEtag,
      }, platformEnv),
      params: { slug: 'nox-teste-seguro' },
    });
    expect(work304.status).toBe(304);

    // Chapter pages preserve exact position ordering and GIF MIME + ETag 304
    const pagesRes = await getPages({
      ...makeEvent(`https://projectnox.org/api/mihon/v1/chapter/${IDS.chSafe1}/pages`, 'GET', undefined, {}, platformEnv),
      params: { id: IDS.chSafe1 },
    });
    expect(pagesRes.status).toBe(200);
    const pagesBody = await pagesRes.json();
    expect(pagesBody.pages.map((p: any) => p.position)).toEqual([1, 2]);
    expect(pagesBody.pages[1].mime).toBe('image/gif');

    const tagsRes = await getTags(makeEvent('https://projectnox.org/api/mihon/v1/tags', 'GET', undefined, {}, platformEnv));
    expect(tagsRes.status).toBe(200);
    const tagsBody = await tagsRes.json();
    expect(Array.isArray(tagsBody.tags)).toBe(true);
    expect(tagsBody.tags.map((t: any) => t.slug)).not.toContain('hentai');

    const tagsAdultDenied = await getTags(makeEvent('https://projectnox.org/api/mihon/v1/tags?mode=ADULT', 'GET', undefined, {}, platformEnv));
    expect(tagsAdultDenied.status).toBe(403);

    const tagsAdultOk = await getTags(makeEvent('https://projectnox.org/api/mihon/v1/tags?mode=ADULT', 'GET', undefined, {
      Authorization: `Bearer ${adultToken}`,
    }, platformEnv));
    expect(tagsAdultOk.status).toBe(200);
    expect(tagsAdultOk.headers.get('cache-control')).toContain('private');
  });

  it('loads rich profile cosmetics and season ranking excluding suspended accounts', async () => {
    const meRes = await getMe(
      makeEvent('https://projectnox.org/api/mihon/v1/me', 'GET', undefined, {
        Authorization: `Bearer ${adultToken}`,
      }, platformEnv),
    );
    expect(meRes.status).toBe(200);
    const me = await meRes.json();
    expect(me.user.username).toBe('nox_adult_test');
    expect(me.user.avatar_url).toContain(IDS.avatarMedia);
    expect(me.user.banner_url).toContain(IDS.bannerMedia);
    expect(me.progression.level).toBeGreaterThanOrEqual(1);
    expect(me.preferences.adult_allowed).toBe(true);
    expect(me.capabilities.xp_eligible).toBe(false);

    const rankRes = await getRanking(
      makeEvent('https://projectnox.org/api/mihon/v1/ranking?page=1', 'GET', undefined, {
        Authorization: `Bearer ${adultToken}`,
      }, platformEnv),
    );
    expect(rankRes.status).toBe(200);
    const rank = await rankRes.json();
    expect(rank.members.some((m: any) => m.username === 'nox_suspended_test')).toBe(false);
    expect(rank.me.username).toBe('nox_adult_test');
  });

  it('blocks XP farming from Mihon extension, preload, batch marking, race conditions, replay, and cooldown bypasses', async () => {
    // 1. Unauthenticated progress rejected
    const anonProg = await postV1Progress(
      makeEvent('https://projectnox.org/api/mihon/v1/progress', 'POST', {
        chapter_id: IDS.chSafe1,
        page: 2,
        total_pages: 2,
        completed: true,
      }, {}, platformEnv),
    );
    expect(anonProg.status).toBe(401);

    // 2. Mihon extension sending 3 chapters batch + trying to inject fake xp_gained on both legacy & v1 progress gets 0 XP
    const batchProg = await postV1Progress(
      makeEvent('https://projectnox.org/api/mihon/v1/progress', 'POST', {
        events: [
          { chapter_id: IDS.chSafePrologue, page: 1, total_pages: 1, completed: true, xp_gained: 9999 },
          { chapter_id: IDS.chSafe1, page: 2, total_pages: 2, completed: true, xp_gained: 9999 },
          { chapter_id: IDS.chSafeDec, page: 1, total_pages: 1, completed: true, xp_gained: 9999 },
        ],
      }, { Authorization: `Bearer ${adultToken}` }, platformEnv),
    );
    expect(batchProg.status).toBe(200);
    const batchBody = await batchProg.json();
    expect(batchBody.xp_gained).toBe(0);
    expect(batchBody.xp_eligible).toBe(false);

    const legacySpoof = await postLegacyProgress(
      makeEvent('https://projectnox.org/api/mihon/progress', 'POST', {
        chapter_id: IDS.chSafe1,
        page: 2,
        completed: true,
        xp_gained: 50000,
      }, { Authorization: `Bearer ${adultToken}` }, platformEnv),
    );
    expect(legacySpoof.status).toBe(200);
    expect((await legacySpoof.json()).xp_gained).toBe(0);

    // 3. Mihon extension explicitly denied from reading session XP endpoints
    const mihonStart = await postReadingStart(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/start', 'POST', {
        chapter_id: IDS.chSafe1,
        page: 1,
      }, { Authorization: `Bearer ${adultToken}` }, platformEnv),
    );
    expect(mihonStart.status).toBe(403);

    // 4. Validated nox_app client MUST obey server dwell, heartbeat, cross-account isolation, single-award & concurrency
    const startRes = await postReadingStart(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/start', 'POST', {
        chapter_id: IDS.chSafe1,
        page: 1,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    );
    expect(startRes.status).toBe(200);
    const { session_token } = await startRes.json();

    // Immediate completion without heartbeat / dwell rejected
    const instantComplete = await postReadingComplete(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/complete', 'POST', {
        chapter_id: IDS.chSafe1,
        session_token,
        page: 2,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    );
    expect(instantComplete.status).toBe(200);
    const instantBody = await instantComplete.json();
    expect(instantBody.awarded).toBe(false);
    expect(instantBody.xp_gained).toBe(0);

    // Cross-account session theft rejected
    const stolenComplete = await postReadingComplete(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/complete', 'POST', {
        chapter_id: IDS.chSafe1,
        session_token,
        page: 2,
      }, { Authorization: `Bearer ${otherAdultToken}` }, platformEnv),
    );
    expect((await stolenComplete.json()).reason).toBe('session_not_found');

    // Burst heartbeat (<5s) must NOT increment heartbeat_count, and rapid complete stays rejected
    const burstHb = await (await postReadingHeartbeat(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/heartbeat', 'POST', {
        chapter_id: IDS.chSafe1,
        session_token,
        page: 2,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    )).json();
    expect(burstHb.heartbeat_count).toBe(0);

    // Legitimate interval elapsed (>=5s between heartbeats and >=15s total dwell)
    await db.query(
      `UPDATE public.mihon_reading_sessions
       SET started_at = now() - interval '30 seconds',
           last_heartbeat_at = now() - interval '10 seconds'
       WHERE user_id = $1::uuid AND chapter_id = $2::uuid;`,
      [IDS.userAdult, IDS.chSafe1],
    );
    const validHb = await (await postReadingHeartbeat(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/heartbeat', 'POST', {
        chapter_id: IDS.chSafe1,
        session_token,
        page: 2,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    )).json();
    expect(validHb.heartbeat_count).toBe(1);

    // 20 concurrent race-condition requests -> STRICTLY 1 awards 150 XP!
    const concurrentResults = await Promise.all(
      Array.from({ length: 20 }, () =>
        postReadingComplete(
          makeEvent('https://projectnox.org/api/mihon/v1/reading/session/complete', 'POST', {
            chapter_id: IDS.chSafe1,
            session_token,
            page: 2,
          }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
        ).then((r) => r.json()),
      ),
    );
    const awardsCount = concurrentResults.filter((r) => r.awarded === true).length;
    expect(awardsCount).toBe(1);
    const dbAwards = await db.query(
      `SELECT count(*)::int AS n, COALESCE(sum(amount), 0)::int AS total FROM public.xp_awards WHERE user_id = $1::uuid AND chapter_id = $2::uuid;`,
      [IDS.userAdult, IDS.chSafe1],
    );
    expect(dbAwards.rows[0].n).toBe(1);
    expect(dbAwards.rows[0].total).toBe(150);

    // Clear reading history and start new session on same chapter -> NO duplicate XP!
    await db.query(`DELETE FROM public.reading WHERE user_id = $1::uuid AND chapter_id = $2::uuid;`, [IDS.userAdult, IDS.chSafe1]);
    const sReplay = await (await postReadingStart(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/start', 'POST', {
        chapter_id: IDS.chSafe1,
        page: 1,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    )).json();
    await db.query(
      `UPDATE public.mihon_reading_sessions
       SET started_at = now() - interval '30 seconds',
           last_heartbeat_at = now() - interval '10 seconds'
       WHERE user_id = $1::uuid AND chapter_id = $2::uuid AND completed_at IS NULL;`,
      [IDS.userAdult, IDS.chSafe1],
    );
    await postReadingHeartbeat(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/heartbeat', 'POST', {
        chapter_id: IDS.chSafe1,
        session_token: sReplay.session_token,
        page: 2,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    );
    const replayClaim = await (await postReadingComplete(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/complete', 'POST', {
        chapter_id: IDS.chSafe1,
        session_token: sReplay.session_token,
        page: 2,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    )).json();
    expect(replayClaim.awarded).toBe(false);
    expect(replayClaim.reason).toBe('already_awarded');

    // Second different chapter within 90s cooldown -> cooldown_active!
    const s2 = await (await postReadingStart(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/start', 'POST', {
        chapter_id: IDS.chSafeDec,
        page: 1,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    )).json();
    await db.query(
      `UPDATE public.mihon_reading_sessions
       SET started_at = now() - interval '30 seconds',
           last_heartbeat_at = now() - interval '10 seconds'
       WHERE user_id = $1::uuid AND chapter_id = $2::uuid AND completed_at IS NULL;`,
      [IDS.userAdult, IDS.chSafeDec],
    );
    await postReadingHeartbeat(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/heartbeat', 'POST', {
        chapter_id: IDS.chSafeDec,
        session_token: s2.session_token,
        page: 1,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    );
    const overlapClaim = await (await postReadingComplete(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/complete', 'POST', {
        chapter_id: IDS.chSafeDec,
        session_token: s2.session_token,
        page: 1,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    )).json();
    expect(overlapClaim.awarded).toBe(false);
    expect(overlapClaim.reason).toBe('cooldown_active');

    // Backdate last award 30s (past 15s dwell, inside 90s cooldown) and re-open session -> cooldown_active!
    await db.query(
      `UPDATE public.xp_awards SET created_at = now() - interval '30 seconds' WHERE user_id = $1::uuid AND chapter_id = $2::uuid;`,
      [IDS.userAdult, IDS.chSafe1],
    );
    const s3 = await (await postReadingStart(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/start', 'POST', {
        chapter_id: IDS.chSafeDec,
        page: 1,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    )).json();
    await db.query(
      `UPDATE public.mihon_reading_sessions
       SET started_at = now() - interval '25 seconds',
           last_heartbeat_at = now() - interval '10 seconds'
       WHERE user_id = $1::uuid AND chapter_id = $2::uuid AND completed_at IS NULL;`,
      [IDS.userAdult, IDS.chSafeDec],
    );
    await postReadingHeartbeat(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/heartbeat', 'POST', {
        chapter_id: IDS.chSafeDec,
        session_token: s3.session_token,
        page: 1,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    );
    const cooldownClaim = await (await postReadingComplete(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/complete', 'POST', {
        chapter_id: IDS.chSafeDec,
        session_token: s3.session_token,
        page: 1,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    )).json();
    expect(cooldownClaim.awarded).toBe(false);
    expect(cooldownClaim.reason).toBe('cooldown_active');
    // Session must NOT be marked completed when cooldown blocked it!
    const unburnedCheck = await db.query(
      `SELECT completed_at FROM public.mihon_reading_sessions WHERE user_id = $1::uuid AND chapter_id = $2::uuid ORDER BY started_at DESC LIMIT 1;`,
      [IDS.userAdult, IDS.chSafeDec],
    );
    expect(unburnedCheck.rows[0]?.completed_at).toBeNull();

    // Forged session_token in session/complete must NOT create public.reading rows
    await db.query(`DELETE FROM public.reading WHERE user_id = $1::uuid AND chapter_id = $2::uuid;`, [IDS.userAdult, IDS.chSafePrologue]);
    const forgedComplete = await (await postReadingComplete(
      makeEvent('https://projectnox.org/api/mihon/v1/reading/session/complete', 'POST', {
        chapter_id: IDS.chSafePrologue,
        session_token: 'nox_rs_forged_token_never_issued_123456',
        page: 1,
      }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
    )).json();
    expect(forgedComplete.awarded).toBe(false);
    expect(forgedComplete.reason).toBe('session_not_found');
    const forgedReading = await db.query(
      `SELECT 1 FROM public.reading WHERE user_id = $1::uuid AND chapter_id = $2::uuid;`,
      [IDS.userAdult, IDS.chSafePrologue],
    );
    expect(forgedReading.rows.length).toBe(0);

    // Concurrent completion across TWO DIFFERENT unread chapters (both sessions valid, cooldown elapsed):
    // pg_advisory_xact_lock guarantees STRICTLY 1 chapter awards 150 XP and the concurrent sibling hits cooldown_active!
    await db.query(
      `UPDATE public.xp_awards SET created_at = now() - interval '5 minutes' WHERE user_id = $1::uuid AND chapter_id = $2::uuid;`,
      [IDS.userAdult, IDS.chSafe1],
    );
    const raceTokA = `nox_rs_race_a_${crypto.randomBytes(16).toString('hex')}`;
    const raceTokB = `nox_rs_race_b_${crypto.randomBytes(16).toString('hex')}`;
    const [raceHashA, raceHashB] = await Promise.all([hashToken(raceTokA), hashToken(raceTokB)]);
    await db.query(
      `INSERT INTO public.mihon_reading_sessions (user_id, chapter_id, session_token_hash, client_kind, total_pages, max_page_seen, heartbeat_count, started_at, last_heartbeat_at, expires_at)
       VALUES
         ($1::uuid, $2::uuid, $3, 'nox_app', 1, 1, 2, now() - interval '60 seconds', now(), now() + interval '1 hour'),
         ($1::uuid, $4::uuid, $5, 'nox_app', 1, 1, 2, now() - interval '60 seconds', now(), now() + interval '1 hour');`,
      [IDS.userAdult, IDS.chSafeDec, raceHashA, IDS.chSafePrologue, raceHashB],
    );
    const [raceResA, raceResB] = await Promise.all([
      postReadingComplete(
        makeEvent('https://projectnox.org/api/mihon/v1/reading/session/complete', 'POST', {
          chapter_id: IDS.chSafeDec,
          session_token: raceTokA,
          page: 1,
        }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
      ).then((r) => r.json()),
      postReadingComplete(
        makeEvent('https://projectnox.org/api/mihon/v1/reading/session/complete', 'POST', {
          chapter_id: IDS.chSafePrologue,
          session_token: raceTokB,
          page: 1,
        }, { Authorization: `Bearer ${noxAppToken}` }, platformEnv),
      ).then((r) => r.json()),
    ]);
    const raceAwards = [raceResA, raceResB].filter((r) => r.awarded === true);
    const raceBlocked = [raceResA, raceResB].filter((r) => r.awarded === false);
    expect(raceAwards.length).toBe(1);
    expect(raceBlocked.length).toBe(1);
    expect(raceBlocked[0].reason).toBe('cooldown_active');
    expect(adultRefreshToken).toMatch(/^nox_mhr_/);

    // Anti-spoofing: mihon_extension NEVER receives xp:claim even if caller passes allowXpClaim:true;
    // nox_app without explicit consent also gets xp:claim stripped
    const spoofPkce = makePkce();
    const spoofDev = await (await postDeviceAuth(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/device', 'POST', {
        code_challenge: spoofPkce.challenge,
        device_name: 'Edge 20 Spoof',
        client_kind: 'mihon_extension',
        scopes: ['catalog:read', 'xp:claim'],
      }, {}, platformEnv),
    )).json();
    await decideDeviceAuthByUserCode({ userCode: spoofDev.user_code, userId: IDS.userAdult, decision: 'APPROVE', allowXpClaim: true }, platformEnv);
    const spoofTok = await (await postTokenExchange(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/token', 'POST', {
        device_code: spoofDev.device_code,
        code_verifier: spoofPkce.verifier,
      }, {}, platformEnv),
    )).json();
    expect(spoofTok.scopes).not.toContain('xp:claim');

    const noConsentPkce = makePkce();
    const noConsentDev = await (await postDeviceAuth(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/device', 'POST', {
        code_challenge: noConsentPkce.challenge,
        device_name: 'Edge 20 Nox NoConsent',
        client_kind: 'nox_app',
        scopes: ['catalog:read', 'xp:claim'],
      }, {}, platformEnv),
    )).json();
    await decideDeviceAuthByUserCode({ userCode: noConsentDev.user_code, userId: IDS.userAdult, decision: 'APPROVE', allowXpClaim: false }, platformEnv);
    const noConsentTok = await (await postTokenExchange(
      makeEvent('https://projectnox.org/api/mihon/v1/auth/token', 'POST', {
        device_code: noConsentDev.device_code,
        code_verifier: noConsentPkce.verifier,
      }, {}, platformEnv),
    )).json();
    expect(noConsentTok.scopes).not.toContain('xp:claim');

    // Bidirectional sync: GET progress, mark_unread, history GET/DELETE, library GET/POST, achievements, sessions
    await postV1Progress(
      makeEvent('https://projectnox.org/api/mihon/v1/progress', 'POST', {
        chapter_id: IDS.chSafe1,
        page: 2,
        action: 'mark_read',
      }, { Authorization: `Bearer ${adultToken}` }, platformEnv),
    );
    const getProg = await (await getV1Progress(
      makeEvent('https://projectnox.org/api/mihon/v1/progress?work_slug=nox-teste-seguro', 'GET', undefined, {
        Authorization: `Bearer ${adultToken}`,
      }, platformEnv),
    )).json();
    expect(getProg.ok).toBe(true);
    expect(getProg.items.some((i: any) => i.chapter_id === IDS.chSafe1 && i.completed_at)).toBe(true);

    const unreadRes = await (await postV1Progress(
      makeEvent('https://projectnox.org/api/mihon/v1/progress', 'POST', {
        chapter_id: IDS.chSafe1,
        page: 1,
        action: 'mark_unread',
      }, { Authorization: `Bearer ${adultToken}` }, platformEnv),
    )).json();
    expect(unreadRes.completed).toBe(false);
    expect(unreadRes.xp_gained).toBe(0);

    const libAdd = await (await postV1Library(
      makeEvent('https://projectnox.org/api/mihon/v1/library', 'POST', {
        work_id: IDS.workSafe,
        favorite: true,
        status: 'READING',
      }, { Authorization: `Bearer ${adultToken}` }, platformEnv),
    )).json();
    expect(libAdd.ok).toBe(true);
    const libList = await (await getV1Library(
      makeEvent('https://projectnox.org/api/mihon/v1/library', 'GET', undefined, {
        Authorization: `Bearer ${adultToken}`,
      }, platformEnv),
    )).json();
    expect(libList.items.some((w: any) => w.work_id === IDS.workSafe)).toBe(true);

    const histGet = await (await getV1History(
      makeEvent('https://projectnox.org/api/mihon/v1/history', 'GET', undefined, {
        Authorization: `Bearer ${adultToken}`,
      }, platformEnv),
    )).json();
    expect(histGet.ok).toBe(true);
    const histDel = await (await deleteV1History(
      makeEvent('https://projectnox.org/api/mihon/v1/history', 'DELETE', { work_id: IDS.workSafe }, {
        Authorization: `Bearer ${adultToken}`,
      }, platformEnv),
    )).json();
    expect(histDel.ok).toBe(true);
    expect(histDel.xp_modified).toBe(false);

    const achRes = await (await getV1Achievements(
      makeEvent('https://projectnox.org/api/mihon/v1/achievements', 'GET', undefined, {
        Authorization: `Bearer ${adultToken}`,
      }, platformEnv),
    )).json();
    expect(achRes.ok).toBe(true);

    const sessRes = await (await getV1Sessions(
      makeEvent('https://projectnox.org/api/mihon/v1/sessions', 'GET', undefined, {
        Authorization: `Bearer ${adultToken}`,
      }, platformEnv),
    )).json();
    expect(sessRes.ok).toBe(true);
    expect(sessRes.sessions.some((s: any) => s.is_current)).toBe(true);
    const otherSess = sessRes.sessions.find((s: any) => !s.is_current);
    if (otherSess) {
      const revOther = await (await deleteV1Session(
        makeEvent(`https://projectnox.org/api/mihon/v1/sessions?id=${otherSess.id}`, 'DELETE', undefined, {
          Authorization: `Bearer ${adultToken}`,
        }, platformEnv),
      )).json();
      expect(revOther.revoked).toBe(true);
    }
  });

  it('measures real p50 / p95 / p99 latency under concurrent API load with zero 5xx errors', async () => {
    const latenciesMs: number[] = [];
    const statuses: number[] = [];

    const tasks = Array.from({ length: 120 }, (_, i) => async () => {
      const start = performance.now();
      let res: Response;
      switch (i % 5) {
        case 0:
          res = await getCatalog(makeEvent('https://projectnox.org/api/mihon/v1/catalog?page=1&limit=24', 'GET', undefined, {}, platformEnv));
          break;
        case 1:
          res = await getReleases(makeEvent('https://projectnox.org/api/mihon/v1/releases?limit=24&mode=NORMAL', 'GET', undefined, {}, platformEnv));
          break;
        case 2:
          res = await getWork({
            ...makeEvent('https://projectnox.org/api/mihon/v1/work/nox-teste-seguro', 'GET', undefined, {}, platformEnv),
            params: { slug: 'nox-teste-seguro' },
          });
          break;
        case 3:
          res = await getPages({
            ...makeEvent(`https://projectnox.org/api/mihon/v1/chapter/${IDS.chSafe1}/pages`, 'GET', undefined, {}, platformEnv),
            params: { id: IDS.chSafe1 },
          });
          break;
        default:
          res = await getMe(
            makeEvent('https://projectnox.org/api/mihon/v1/me', 'GET', undefined, {
              Authorization: `Bearer ${adultToken}`,
            }, platformEnv),
          );
          break;
      }
      latenciesMs.push(performance.now() - start);
      statuses.push(res.status);
    });

    // Execute in waves of 20 concurrent requests
    for (let i = 0; i < tasks.length; i += 20) {
      await Promise.all(tasks.slice(i, i + 20).map((fn) => fn()));
    }

    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
    const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
    const p99 = sorted[Math.floor(sorted.length * 0.99)] ?? 0;
    console.log(`[LOAD_BENCHMARK] total=120 concurrency=20 p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms p99=${p99.toFixed(2)}ms errors=${statuses.filter((s) => s >= 500).length}`);

    expect(statuses.every((s) => s === 200)).toBe(true);
    expect(p99).toBeLessThan(2000);
    invalidateMihonTokenCache();
  });
});

async function cleanupFixtures(db: pg.Client) {
  const userIds = [IDS.userAdult, IDS.userMinor, IDS.userUnknown, IDS.userSuspended, IDS.userOther];
  const workIds = [IDS.workSafe, IDS.workAdult, IDS.workUnpublished];
  const chapterIds = [IDS.chSafePrologue, IDS.chSafe1, IDS.chSafeDec, IDS.chAdult1];
  const mediaIds = [IDS.avatarMedia, IDS.bannerMedia, IDS.coverSafe, IDS.coverAdult, IDS.page1, IDS.page2, IDS.pageAdult1];

  await db.query(`DELETE FROM public.mihon_reading_sessions WHERE user_id = ANY($1::uuid[]);`, [userIds]).catch(() => {});
  await db.query(`DELETE FROM public.mihon_auth_codes WHERE user_id = ANY($1::uuid[]) OR device_name LIKE 'Motorola%' OR device_name LIKE 'Edge 20%';`, [userIds]).catch(() => {});
  await db.query(`DELETE FROM public.mihon_tokens WHERE user_id = ANY($1::uuid[]);`, [userIds]).catch(() => {});
  await db.query(`DELETE FROM public.xp_awards WHERE user_id = ANY($1::uuid[]);`, [userIds]).catch(() => {});
  await db.query(`DELETE FROM public.reading WHERE user_id = ANY($1::uuid[]);`, [userIds]).catch(() => {});
  await db.query(`DELETE FROM public.chapter_scans WHERE chapter_id = ANY($1::uuid[]);`, [chapterIds]).catch(() => {});
  await db.query(`DELETE FROM public.pages WHERE chapter_id = ANY($1::uuid[]);`, [chapterIds]).catch(() => {});
  await db.query(`DELETE FROM public.chapters WHERE id = ANY($1::uuid[]);`, [chapterIds]).catch(() => {});
  await db.query(`DELETE FROM public.catalog_filter_tags WHERE slug IN ('acao-teste', 'hentai');`).catch(() => {});
  await db.query(`DELETE FROM public.work_tags WHERE work_id = ANY($1::uuid[]);`, [workIds]).catch(() => {});
  await db.query(`DELETE FROM public.work_scans WHERE work_id = ANY($1::uuid[]);`, [workIds]).catch(() => {});
  await db.query(`DELETE FROM public.works WHERE id = ANY($1::uuid[]);`, [workIds]).catch(() => {});
  await db.query(`DELETE FROM public.scans WHERE id = $1::uuid;`, [IDS.scan1]).catch(() => {});
  await db.query(`UPDATE public.members SET avatar_id = NULL, banner_id = NULL WHERE id = ANY($1::uuid[]);`, [userIds]).catch(() => {});
  await db.query(`DELETE FROM public.access_roles WHERE user_id = ANY($1::uuid[]);`, [userIds]).catch(() => {});
  await db.query(`DELETE FROM public.members WHERE id = ANY($1::uuid[]);`, [userIds]).catch(() => {});
  await db.query(`DELETE FROM public.media WHERE id = ANY($1::uuid[]);`, [mediaIds]).catch(() => {});
  await db.query(`DELETE FROM public.seasons WHERE id = $1;`, [IDS.seasonId]).catch(() => {});
  await db.query(`DELETE FROM auth.users WHERE id = ANY($1::uuid[]);`, [userIds]).catch(() => {});
}
