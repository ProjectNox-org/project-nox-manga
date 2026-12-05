import test from 'node:test';
import assert from 'node:assert/strict';
import mihonRoutes from '../mihon.js';

const CH = '11111111-1111-4111-8111-111111111111';
// Fake DB: one adult work with one published chapter; honours the visibility predicates by inspecting SQL.
function setup({ adultToken = false } = {}) {
  const routes = {};
  const app = { get: (p, h) => (routes['GET ' + p] = h), post: (p, h) => (routes['POST ' + p] = h) };
  const pool = {
    async query(sql, args) {
      if (sql.includes('mihon_tokens')) return { rows: adultToken ? [{ user_id: 'u', age_status: 'ADULT', revoked: false }] : [] };
      if (sql.includes('FROM public.works w') && sql.includes('count(*) OVER()')) {
        const all = [{ id: 'a', content_rating: 'ADULT_18', total: 2 }, { id: 'g', content_rating: 'GENERAL', total: 2 }];
        return { rows: sql.includes("<> 'ADULT_18'") ? [{ ...all[1], total: 1 }] : all };
      }
      if (sql.includes('FROM public.works WHERE slug')) {
        assert.match(sql, /published IS NOT FALSE/);
        return { rows: args[0] === 'adulta' ? [{ id: 'a', content_rating: 'ADULT_18' }] : [] };
      }
      if (sql.includes('FROM public.chapters c JOIN public.works w')) {
        assert.match(sql, /published_at IS NOT NULL AND w.published IS NOT FALSE/);
        return { rows: args[0] === CH ? [{ id: CH, content_rating: 'ADULT_18' }] : [] };
      }
      return { rows: [] };
    },
  };
  mihonRoutes(app, pool);
  return routes;
}
function reply() {
  const r = { code: 200, headers: {}, body: undefined };
  r.header = (k, v) => ((r.headers[k] = v), r);
  r.code = (c) => ((r.status = c), r);
  r.send = (b) => ((r.body = b), r);
  return r;
}
const req = (o = {}, auth) => ({ headers: auth ? { authorization: 'Bearer tok' } : {}, query: {}, params: {}, ...o });

test('catalog hides ADULT_18 without an ADULT token and stays publicly cacheable', async () => {
  const rep = reply();
  const out = await setup()['GET /api/mihon/catalog'](req(), rep);
  assert.deepEqual(out.works.map((w) => w.id), ['g']);
  assert.match(rep.headers['cache-control'], /^public/);
});

test('catalog shows ADULT_18 to an ADULT token, never shared-cacheable', async () => {
  const rep = reply();
  const out = await setup({ adultToken: true })['GET /api/mihon/catalog'](req({}, true), rep);
  assert.equal(out.works.length, 2);
  assert.equal(rep.headers['cache-control'], 'private, no-store');
});

test('work: unpublished/unknown slug and adult without token are 404', async () => {
  const r = setup();
  for (const slug of ['despublicada', 'adulta']) {
    const rep = reply();
    await r['GET /api/mihon/work/:slug'](req({ params: { slug } }), rep);
    assert.equal(rep.status, 404, slug);
  }
});

test('pages: invalid id is 404 (not 500), adult chapter needs ADULT token, unpublished is 404', async () => {
  const r = setup();
  for (const id of ['xyz', CH, '22222222-2222-4222-8222-222222222222']) {
    const rep = reply();
    await r['GET /api/mihon/chapter/:id/pages'](req({ params: { id } }), rep);
    assert.equal(rep.status, 404, id);
  }
  const rep = reply();
  const out = await setup({ adultToken: true })['GET /api/mihon/chapter/:id/pages'](req({ params: { id: CH } }, true), rep);
  assert.equal(out.chapter_id, CH);
  assert.equal(rep.headers['cache-control'], 'private, no-store');
});
