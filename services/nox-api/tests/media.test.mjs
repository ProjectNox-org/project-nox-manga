import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import mediaRoutes, { flushPendingMediaWrites } from '../media.js';

function makeReply() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    header(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    removeHeader(k) { delete this.headers[k.toLowerCase()]; return this; },
    code(c) { this.statusCode = c; return this; },
    send(b) { this.body = b; return this; }
  };
}

test('B-032 fallback recovers media from <bot_reference>_LEGACY without leaking tokens', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-media-test-'));
  const origCache = process.env.NOX_MEDIA_CACHE;
  process.env.NOX_MEDIA_CACHE = tmpDir;

  const primaryToken = 'fake-primary-cred';
  const legacyToken = 'fake-legacy-cred';
  const mediaId = 'fc595978-b0e1-40c8-8342-acb1e07608f1';
  const calls = [];
  const logs = [];

  const routes = {};
  const app = {
    log: {
      info: (...a) => logs.push(JSON.stringify(a)),
      warn: (...a) => logs.push(JSON.stringify(a))
    },
    get: (p, h) => { routes[p] = h; }
  };

  const pool = {
    async query(sql) {
      if (sql.includes('from media where id')) {
        return {
          rows: [{
            id: mediaId,
            provider_key: 'BQACAgEAAyEGAAMBA4O4cgAB_TEST',
            bot_reference: 'MANGA_STORAGE_01',
            mime: 'image/webp',
            bytes: 4,
            sha256: 'deadbeef',
            access_class: 'PUBLIC',
            status: 'ACTIVE',
            storage_ready: true
          }]
        };
      }
      return { rows: [] };
    }
  };

  try {
    await mediaRoutes(app, {
      pool,
      tokens: {
        MANGA_STORAGE_01: primaryToken,
        MANGA_STORAGE_01_LEGACY: legacyToken
      },
      tg: async (tk, method) => {
        calls.push({ tk, method });
        const err = new Error('telegram');
        err.status = 400;
        err.code = 'Bad Request: wrong file_id or the file is temporarily unavailable';
        throw err;
      },
      tgRetry: async (tk, method) => {
        calls.push({ tk, method });
        if (tk === legacyToken) return { file_path: 'documents/file_1.webp' };
        const err = new Error('telegram');
        err.status = 400;
        err.code = 'Bad Request: wrong file_id';
        throw err;
      },
      download: async (tk) => {
        if (tk === legacyToken) return Buffer.from('RIFF');
        throw new Error('unexpected_token');
      }
    });

    const reply = makeReply();
    await routes['/midia/:id']({
      params: { id: mediaId },
      query: {},
      headers: {},
      log: app.log
    }, reply);

    assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.body, Buffer.from('RIFF'));
    assert.equal(calls.some((c) => c.tk === primaryToken), true);
    assert.equal(calls.some((c) => c.tk === legacyToken), true);

    const allLogs = logs.join('\n');
    assert.equal(allLogs.includes(primaryToken), false);
    assert.equal(allLogs.includes(legacyToken), false);
  } finally {
    await flushPendingMediaWrites();
    if (origCache === undefined) delete process.env.NOX_MEDIA_CACHE;
    else process.env.NOX_MEDIA_CACHE = origCache;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('502 error response never leaks telegram token when all bots fail', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-media-test-fail-'));
  const origCache = process.env.NOX_MEDIA_CACHE;
  process.env.NOX_MEDIA_CACHE = tmpDir;

  const primaryToken = 'fake-primary-secret-value';
  const mediaId = '11111111-1111-4111-8111-111111111111';
  const routes = {};
  const logs = [];
  const app = {
    log: {
      info: (...a) => logs.push(JSON.stringify(a)),
      warn: (...a) => logs.push(JSON.stringify(a))
    },
    get: (p, h) => { routes[p] = h; }
  };

  try {
    await mediaRoutes(app, {
      pool: {
        async query(sql) {
          if (sql.includes('from media where id')) {
            return {
              rows: [{
                id: mediaId,
                provider_key: 'BAD_FID',
                bot_reference: 'MANGA_STORAGE_01',
                mime: 'image/webp',
                bytes: 4,
                sha256: 'deadbeef',
                access_class: 'PUBLIC',
                status: 'ACTIVE',
                storage_ready: true
              }]
            };
          }
          return { rows: [] };
        }
      },
      tokens: { MANGA_STORAGE_01: primaryToken },
      tg: async () => {
        const err = new Error('telegram');
        err.status = 400;
        err.code = 'Bad Request: wrong file_id';
        throw err;
      },
      tgRetry: async () => {
        const err = new Error('telegram');
        err.status = 400;
        err.code = 'Bad Request: wrong file_id';
        throw err;
      }
    });

    const reply = makeReply();
    await routes['/midia/:id']({
      params: { id: mediaId },
      query: {},
      headers: {},
      log: app.log
    }, reply);

    assert.equal(reply.statusCode, 502);
    const serialized = JSON.stringify(reply.body) + logs.join('\n');
    assert.equal(serialized.includes(primaryToken), false);
  } finally {
    await flushPendingMediaWrites();
    if (origCache === undefined) delete process.env.NOX_MEDIA_CACHE;
    else process.env.NOX_MEDIA_CACHE = origCache;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('media.js allows READY|PUBLIC covers and blocks REVOKED, DELETED, null status, and non-PUBLIC access_class', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-media-status-'));
  const origCache = process.env.NOX_MEDIA_CACHE;
  process.env.NOX_MEDIA_CACHE = tmpDir;

  const cases = [
    { id: '22222222-2222-4222-8222-222222222201', status: 'READY', access_class: 'PUBLIC', expect: 200 },
    { id: '22222222-2222-4222-8222-222222222202', status: 'REVOKED', access_class: 'PUBLIC', expect: 404 },
    { id: '22222222-2222-4222-8222-222222222203', status: 'DELETED', access_class: 'PUBLIC', expect: 404 },
    { id: '22222222-2222-4222-8222-222222222204', status: 'ACTIVE', access_class: 'PRIVATE', expect: 404 },
    { id: '22222222-2222-4222-8222-222222222205', status: null, access_class: 'PUBLIC', expect: 404 },
    { id: '22222222-2222-4222-8222-222222222206', status: 'ACTIVE', access_class: null, expect: 404 }
  ];
  const byId = new Map(cases.map((c) => [c.id, c]));
  const routes = {};
  const app = { log: { info() {}, warn() {} }, get: (p, h) => { routes[p] = h; } };

  try {
    await mediaRoutes(app, {
      pool: {
        async query(sql, params) {
          if (sql.includes('from media where id')) {
            const c = byId.get(params[0]);
            return {
              rows: [{
                id: c.id,
                provider_key: 'FID_OK',
                bot_reference: 'MANGA_STORAGE_01',
                mime: 'image/webp',
                bytes: 4,
                sha256: 'abc',
                access_class: c.access_class,
                status: c.status,
                storage_ready: true
              }]
            };
          }
          return { rows: [] };
        }
      },
      tokens: { MANGA_STORAGE_01: 'fake-tok' },
      tg: async () => ({ file_path: 'documents/cover.webp' }),
      download: async () => Buffer.from('RIFF')
    });

    for (const c of cases) {
      const reply = makeReply();
      await routes['/midia/:id']({ params: { id: c.id }, query: {}, headers: {}, log: app.log }, reply);
      assert.equal(reply.statusCode, c.expect, `status=${c.status} access=${c.access_class}`);
    }
  } finally {
    await flushPendingMediaWrites();
    if (origCache === undefined) delete process.env.NOX_MEDIA_CACHE;
    else process.env.NOX_MEDIA_CACHE = origCache;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('/midia/status rejects external requests without service token and allows direct loopback', async () => {
  const routes = {};
  const app = { log: { info() {}, warn() {} }, get: (p, h) => { routes[p] = h; } };
  await mediaRoutes(app, {
    pool: { async query() { return { rows: [{ total: 0, hoje: 0 }] }; } },
    tokens: { MANGA_STORAGE_01: 'fake-tok' }
  });

  const extReply = makeReply();
  await routes['/midia/status']({ ip: '127.0.0.1', headers: { 'x-forwarded-for': '203.0.113.5' } }, extReply);
  assert.equal(extReply.statusCode, 401);

  const localReply = makeReply();
  const out = await routes['/midia/status']({ ip: '127.0.0.1', headers: {} }, localReply);
  assert.equal(out.bots_configurados, 1);
});

test('/midia/:id sets CDN-Cache-Control and Accept-Ranges headers and handles 404 fast-path recovery without looping', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-media-test-404-'));
  const origCache = process.env.NOX_MEDIA_CACHE;
  process.env.NOX_MEDIA_CACHE = tmpDir;

  const mediaId = '22222222-2222-4222-8222-222222222222';
  let getFileCalls = 0;
  let dlCalls = 0;
  const routes = {};
  const app = {
    log: { info() {}, warn() {} },
    get: (p, h) => { routes[p] = h; }
  };

  try {
    await mediaRoutes(app, {
      pool: {
        async query(sql) {
          if (sql.includes('from media where id')) {
            return {
              rows: [{
                id: mediaId,
                provider_key: 'FILE_ID_TEST_404',
                bot_reference: 'MANGA_STORAGE_01',
                mime: 'image/webp',
                bytes: 4,
                sha256: null,
                access_class: 'PUBLIC',
                status: 'ACTIVE',
                storage_ready: true
              }]
            };
          }
          return { rows: [] };
        }
      },
      tokens: { MANGA_STORAGE_01: 'tok-404-test' },
      tg: async (_tk, method) => {
        if (method === 'getFile') {
          getFileCalls++;
          return { file_path: `photos/p_${getFileCalls}.webp` };
        }
        return {};
      },
      tgRetry: async () => {
        throw Object.assign(new Error('nope'), { status: 400 });
      },
      download: async (_tk, filePath) => {
        dlCalls++;
        if (filePath === 'photos/p_1.webp') {
          throw Object.assign(new Error('not found'), { status: 404 });
        }
        return Buffer.from('RIFF');
      }
    });

    const r1 = makeReply();
    await routes['/midia/:id']({ params: { id: mediaId }, query: {}, headers: {}, log: app.log }, r1);
    assert.equal(r1.statusCode, 502);
    assert.equal(r1.headers['cdn-cache-control'], 'no-store');
    assert.equal(dlCalls, 1);

    const r2 = makeReply();
    await routes['/midia/:id']({ params: { id: mediaId }, query: {}, headers: {}, log: app.log }, r2);
    assert.equal(r2.statusCode, 200);
    assert.equal(r2.headers['cdn-cache-control'], 'public, max-age=31536000');
    assert.equal(r2.headers['cloudflare-cdn-cache-control'], 'public, max-age=31536000');
    assert.equal(r2.headers['accept-ranges'], 'bytes');
    assert.equal(getFileCalls, 2);
  } finally {
    await flushPendingMediaWrites();
    if (origCache === undefined) delete process.env.NOX_MEDIA_CACHE;
    else process.env.NOX_MEDIA_CACHE = origCache;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('POST /internal/warm-media rejects external caller and queues valid loopback IDs', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-media-test-warm-'));
  const origCache = process.env.NOX_MEDIA_CACHE;
  process.env.NOX_MEDIA_CACHE = tmpDir;

  const postRoutes = {};
  const app = {
    log: { info() {}, warn() {} },
    get: () => {},
    post: (p, h) => { postRoutes[p] = h; }
  };

  try {
    await mediaRoutes(app, {
      pool: { async query() { return { rows: [] }; } },
      tokens: { MANGA_STORAGE_01: 'tok-warm' }
    });

    assert.equal(typeof postRoutes['/internal/warm-media'], 'function');

    const extReply = makeReply();
    await postRoutes['/internal/warm-media'](
      { ip: '127.0.0.1', headers: { 'x-forwarded-for': '198.51.100.1' }, body: { ids: ['33333333-3333-4333-8333-333333333333'] } },
      extReply
    );
    assert.equal(extReply.statusCode, 401);

    const localReply = makeReply();
    await postRoutes['/internal/warm-media'](
      { ip: '127.0.0.1', headers: {}, body: { ids: ['33333333-3333-4333-8333-333333333333', 'bad-id'], widths: [192, 9999] } },
      localReply
    );
    assert.equal(localReply.statusCode, 202);
    assert.equal(localReply.body?.queued, 1);

    const rawWarmReply = makeReply();
    await postRoutes['/internal/warm-media'](
      { ip: '127.0.0.1', headers: {}, body: { ids: ['33333333-3333-4333-8333-333333333333'], mode: 'raw', concurrency: 6 } },
      rawWarmReply
    );
    assert.equal(rawWarmReply.statusCode, 202);
    assert.equal(rawWarmReply.body?.mode, 'raw');
    assert.equal(rawWarmReply.body?.concurrency, 6);
  } finally {
    await flushPendingMediaWrites();
    if (origCache === undefined) delete process.env.NOX_MEDIA_CACHE;
    else process.env.NOX_MEDIA_CACHE = origCache;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('hot RAM cache serves immediate follow-up hits without re-downloading from Telegram', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-media-ram-'));
  const origCache = process.env.NOX_MEDIA_CACHE;
  process.env.NOX_MEDIA_CACHE = tmpDir;

  const mediaId = '44444444-4444-4444-8444-444444444444';
  const payload = Buffer.from('RAW_PAGE_BYTES_OK');
  let dlCount = 0;
  const routes = {};
  const app = {
    log: { info() {}, warn() {} },
    get: (p, h) => { routes[p] = h; }
  };

  try {
    await mediaRoutes(app, {
      pool: {
        async query(sql) {
          if (sql.includes('from media where id')) {
            return {
              rows: [{
                id: mediaId,
                provider_key: 'PK_HOT_1',
                bot_reference: 'MANGA_STORAGE_01',
                mime: 'image/webp',
                bytes: payload.length,
                sha256: 'hotsha',
                access_class: 'PUBLIC',
                status: 'ACTIVE',
                storage_ready: true
              }]
            };
          }
          return { rows: [] };
        }
      },
      tokens: { MANGA_STORAGE_01: 'tok-hot' },
      tg: async () => ({ file_path: 'documents/hot.webp' }),
      download: async () => {
        dlCount++;
        return payload;
      }
    });

    const r1 = makeReply();
    await routes['/midia/:id']({ params: { id: mediaId }, query: {}, headers: {}, log: app.log }, r1);
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.headers['x-nox-cache'], 'MISS');
    assert.equal(dlCount, 1);

    // Delete disk file if already flushed so only hot RAM cache can satisfy the 2nd hit
    await flushPendingMediaWrites();
    await fsp.rm(path.join(tmpDir, mediaId), { force: true });

    const r2 = makeReply();
    await routes['/midia/:id']({ params: { id: mediaId }, query: {}, headers: {}, log: app.log }, r2);
    assert.equal(r2.statusCode, 200);
    assert.equal(r2.headers['x-nox-cache'], 'HIT');
    assert.deepEqual(r2.body, payload);
    assert.equal(dlCount, 1);
  } finally {
    await flushPendingMediaWrites();
    if (origCache === undefined) delete process.env.NOX_MEDIA_CACHE;
    else process.env.NOX_MEDIA_CACHE = origCache;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('telegram-h2 exports multi-session 4 MiB window pool stats', async () => {
  const { getTelegramTransportStats } = await import('../telegram-h2.js');
  const st = getTelegramTransportStats();
  assert.ok(st.poolSize >= 1);
  assert.equal(st.initialWindowBytes, 4 * 1024 * 1024);
  assert.equal(st.localWindowBytes, 16 * 1024 * 1024);
  assert.ok('activeStreams' in st);
  assert.ok('h2ConnectsTotal' in st);
});

test('/internal/warm-media supports mode=reader + bulk ANY($1) query + pathIds pathCache pre-resolution + variant RAM cache', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-media-reader-warm-'));
  const varDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-var-reader-warm-'));
  const origCache = process.env.NOX_MEDIA_CACHE;
  const origSecret = process.env.NOX_SERVICO_SECRET;
  process.env.NOX_MEDIA_CACHE = tmpDir;
  process.env.NOX_SERVICO_SECRET = 'reader-warm-secret';

  const sharp = (await import('sharp')).default;
  const srcPng = await sharp({
    create: { width: 1080, height: 120, channels: 3, background: { r: 30, g: 40, b: 60 } }
  }).png().toBuffer();

  const page1Id = '55555555-5555-4555-8555-555555555551';
  const page2Id = '55555555-5555-4555-8555-555555555552';
  let bulkQueries = 0;
  let getFileCalls = [];
  let dlCalls = [];
  const routes = {};
  const app = {
    log: { info() {}, warn() {} },
    get: (p, h) => { routes[`GET:${p}`] = h; },
    post: (p, h) => { routes[`POST:${p}`] = h; }
  };

  try {
    await mediaRoutes(app, {
      variantDir: varDir,
      pool: {
        async query(sql, params) {
          if (sql.includes('ANY($1::uuid[])')) {
            bulkQueries++;
            return {
              rows: (params?.[0] || []).map((id, idx) => ({
                id,
                provider_key: `PK_R_${idx + 1}`,
                bot_reference: 'MANGA_STORAGE_01',
                mime: 'image/webp',
                bytes: srcPng.length,
                sha256: `sha_r_${idx + 1}`,
                access_class: 'PUBLIC',
                status: 'ACTIVE',
                storage_ready: true,
                purpose: 'chapter'
              }))
            };
          }
          return { rows: [] };
        }
      },
      tokens: { MANGA_STORAGE_01: 'tok-reader-warm' },
      tg: async (_tok, method, body) => {
        getFileCalls.push(body?.file_id);
        return { file_path: `documents/${body?.file_id}.webp` };
      },
      download: async (_tok, fp) => {
        dlCalls.push(fp);
        return srcPng;
      }
    });

    const warmReply = makeReply();
    await routes['POST:/internal/warm-media'](
      {
        ip: '127.0.0.1',
        headers: { 'x-nox-token': 'reader-warm-secret' },
        body: { ids: [page1Id], pathIds: [page2Id], mode: 'reader', variantWidth: 540, concurrency: 2 },
        log: app.log
      },
      warmReply
    );
    assert.equal(warmReply.statusCode, 202);
    assert.equal(warmReply.body.mode, 'reader');
    assert.equal(warmReply.body.variantWidth, 540);
    assert.equal(warmReply.body.pathQueued, 1);

    await new Promise((r) => setTimeout(r, 200));
    await flushPendingMediaWrites();
    assert.equal(bulkQueries, 1);
    assert.ok(getFileCalls.includes('PK_R_1'));
    assert.ok(getFileCalls.includes('PK_R_2'));
    assert.equal(dlCalls.length, 1);

    // Delete on-disk variant file so only hotVariantCache can serve the w=540 hit immediately
    const varFiles = await fsp.readdir(varDir);
    for (const sub of varFiles) {
      await fsp.rm(path.join(varDir, sub), { recursive: true, force: true });
    }

    const rVar = makeReply();
    await routes['GET:/midia/:id'](
      { params: { id: page1Id }, query: { w: '540' }, headers: {}, log: app.log },
      rVar
    );
    assert.equal(rVar.statusCode, 200);
    assert.equal(rVar.headers['x-nox-cache'], 'HIT');
    assert.equal(rVar.headers['x-nox-opt'], 'webp');
    assert.ok(Buffer.isBuffer(rVar.body) && rVar.body.length > 0 && rVar.body.length < srcPng.length);
  } finally {
    await flushPendingMediaWrites();
    if (origCache === undefined) delete process.env.NOX_MEDIA_CACHE;
    else process.env.NOX_MEDIA_CACHE = origCache;
    if (origSecret === undefined) delete process.env.NOX_SERVICO_SECRET;
    else process.env.NOX_SERVICO_SECRET = origSecret;
    await fsp.rm(tmpDir, { recursive: true, force: true });
    await fsp.rm(varDir, { recursive: true, force: true });
  }
});
