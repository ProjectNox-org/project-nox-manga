import test from 'node:test';
import assert from 'node:assert/strict';
import scanRoutes from '../scan.js';
import scan2Routes from '../scan2.js';
import denunciaRoutes from '../denuncia.js';
import admin2Routes from '../admin2.js';
import uploadRoutes from '../upload.js';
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

function makeApp() {
  const routes = {};
  return {
    routes,
    app: {
      log: { info() {}, warn() {}, error() {} },
      addContentTypeParser() {},
      get(p, a, b) { routes[`GET ${p}`] = typeof a === 'function' ? a : b; },
      post(p, a, b) { routes[`POST ${p}`] = typeof a === 'function' ? a : b; }
    }
  };
}

test('scan routes hide private production chapters unauthenticated and block non-member IDOR', async () => {
  const { app, routes } = makeApp();
  const scanId = '11111111-1111-4111-8111-111111111111';
  const pool = {
    async query(sql) {
      if (sql.includes('FROM scans WHERE slug')) {
        return {
          rows: [{
            id: scanId, name: 'Scan', slug: 'scan-a', status: 'ACTIVE', description: 'pub',
            website: null, discord: null, is_official: false, pause_uploads: false,
            emergency_mode: true, emergency_reason: 'secret_reason', status_reason: 'internal_note'
          }]
        };
      }
      if (sql.includes('FROM public.api_session')) {
        return { rows: [{ id: '22222222-2222-4222-8222-222222222222', email: 'u@test' }] };
      }
      if (sql.includes('FROM public.access_roles')) return { rows: [{ role: 'USER' }] };
      if (sql.includes('FROM public.scan_members')) return { rows: [] };
      return { rows: [] };
    }
  };

  await scanRoutes(app, pool);
  await scan2Routes(app, pool);

  const pubRes = await routes['GET /api/scan/:slug']({ params: { slug: 'scan-a' }, cookies: {} }, makeReply());
  assert.equal(pubRes.total_capitulos, 0);
  assert.deepEqual(pubRes.capitulos, []);
  assert.equal('emergency_reason' in pubRes.scan, false);
  assert.equal('status_reason' in pubRes.scan, false);

  const r1 = makeReply();
  await routes['GET /api/scan/module']({ query: { scan_id: scanId }, cookies: {} }, r1);
  assert.equal(r1.statusCode, 401);

  const r2 = makeReply();
  await routes['GET /api/scan/attachments']({ query: { scan_id: scanId }, cookies: { 'nox-auth-token': 'tok' } }, r2);
  assert.equal(r2.statusCode, 403);
});

test('POST /api/invite rejects arbitrary roles and uses cryptographic invite code', async () => {
  const { app, routes } = makeApp();
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM public.api_session')) return { rows: [{ id: 'u1', email: 'e@test' }] };
      if (sql.includes('FROM public.access_roles')) return { rows: [{ role: 'STAFF_SITE', suspended: false }] };
      if (sql.includes('INSERT INTO public.scan_invites')) {
        return { rows: [{ id: 'i1', code: params[1], role: params[2], expires_at: 'now', status: 'PENDING' }] };
      }
      return { rows: [] };
    }
  };
  await denunciaRoutes(app, pool);

  const badRoleReply = makeReply();
  await routes['POST /api/invite']({ body: { role: 'SUPER_ADMIN' }, cookies: { 'nox-auth-token': 't' } }, badRoleReply);
  assert.equal(badRoleReply.statusCode, 400);

  const okReply = makeReply();
  await routes['POST /api/invite']({ body: { role: 'TRANSLATOR' }, cookies: { 'nox-auth-token': 't' } }, okReply);
  assert.equal(okReply.statusCode, 201);
  assert.match(okReply.body.convite.code, /^NX[A-Z0-9_-]{8}$/);
});

test('admin2 enforces ADMIN for health/staff/gestao and avoids multi-query fanout', async () => {
  const { app, routes } = makeApp();
  let workQueries = 0;
  const pool = {
    async query(sql) {
      if (sql.includes('FROM public.api_session')) {
        return { rows: [{ id: 'u1', email: 'e@test', role: 'STAFF_SITE', suspended: false }] };
      }
      if (sql.includes('FROM public.works')) workQueries++;
      return { rows: [{ n: 1 }] };
    }
  };
  await admin2Routes(app, pool);

  const rHealth = makeReply();
  await routes['GET /api/admin/secao/:secao']({ params: { secao: 'health' }, cookies: { 'nox-auth-token': 't' } }, rHealth);
  assert.equal(rHealth.statusCode, 403);

  const rTags = await routes['GET /api/admin/secao/:secao']({ params: { secao: 'tags' }, cookies: { 'nox-auth-token': 't' } }, makeReply());
  assert.equal(rTags.ok, true);
  assert.equal(workQueries, 0);
});

test('POST /api/upload requires staff role for editorial uploads', async () => {
  const { app, routes } = makeApp();
  const pool = {
    async query(sql) {
      if (sql.includes('from public.api_session')) return { rows: [{ id: 'u1', email: 'u@test' }] };
      if (sql.includes('FROM public.access_roles')) return { rows: [{ role: 'USER', suspended: false }] };
      return { rows: [] };
    }
  };
  await uploadRoutes(app, pool);
  const r = makeReply();
  await routes['POST /api/upload']({ cookies: { 'nox-auth-token': 't' }, headers: {}, body: Buffer.from([1]) }, r);
  assert.equal(r.statusCode, 403);
});

test('media.js recoverMedia query restores $2/$3/$1 parameter placeholders', async () => {
  const { app, routes } = makeApp();
  const os = await import('node:os');
  const path = await import('node:path');
  const fsp = await import('node:fs/promises');
  const crypto = await import('node:crypto');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'nox-rec-sql-'));
  const origCache = process.env.NOX_MEDIA_CACHE;
  process.env.NOX_MEDIA_CACHE = tmp;
  const queries = [];
  const buf = Buffer.from('RIFF1234WEBP');
  const sha = crypto.createHash('sha256').update(buf).digest('hex');

  try {
    await mediaRoutes(app, {
      pool: {
        async query(sql, params) {
          queries.push({ sql, params });
          if (sql.includes('from media where id')) {
            return {
              rows: [{
                id: '33333333-3333-4333-8333-333333333333',
                provider_key: 'BAD_FID',
                bot_reference: 'MANGA_STORAGE_03',
                mime: 'image/webp',
                bytes: buf.length,
                sha256: sha,
                access_class: 'PUBLIC',
                status: 'ACTIVE',
                storage_ready: true
              }]
            };
          }
          if (sql.includes('from media_recovery where media_id')) {
            return {
              rows: [{ dest_chat: -1001, dest_message_id: 42, file_id: 'NEW_FID', bytes: buf.length, sha_ok: true }]
            };
          }
          return { rows: [] };
        }
      },
      tokens: { MANGA_STORAGE_01: 'tok-src', MANGA_STORAGE_03: 'tok-03' },
      tg: async () => { const e = new Error('telegram'); e.status = 400; e.code = 'wrong file_id'; throw e; },
      tgRetry: async (_t, method, body) => {
        if (method === 'getFile' && body?.file_id === 'NEW_FID') return { file_path: 'doc/new.webp' };
        const e = new Error('telegram'); e.status = 400; e.code = 'wrong file_id'; throw e;
      },
      download: async () => buf
    });
    const r = makeReply();
    await routes['GET /midia/:id'](
      { params: { id: '33333333-3333-4333-8333-333333333333' }, query: {}, headers: {}, log: { info() {}, warn() {} } },
      r
    );
    assert.equal(r.statusCode, 200);
    const upd = queries.find((q) => q.sql.includes('update media set provider_key'));
    assert.ok(upd, 'expected parameterized update media query');
    assert.ok(upd.sql.includes('$1') && upd.sql.includes('$2') && upd.sql.includes('$3'));
    assert.deepEqual(upd.params, ['33333333-3333-4333-8333-333333333333', 'NEW_FID', 'MANGA_STORAGE_01']);
  } finally {
    const { flushPendingMediaWrites } = await import('../media.js');
    await flushPendingMediaWrites();
    if (origCache === undefined) delete process.env.NOX_MEDIA_CACHE;
    else process.env.NOX_MEDIA_CACHE = origCache;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
