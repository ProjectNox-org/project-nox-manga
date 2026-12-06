import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import mediaRoutes from '../media.js';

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
