import test from 'node:test';
import assert from 'node:assert/strict';
import catalogRoutes from '../catalog.js';

// B-064: fake DB holding only an UNPUBLISHED chapter/work; it answers only queries that do not filter publication.
function setup() {
  const routes = {};
  const sqls = [];
  const app = { get: (p, optsOrH, h) => (routes[p] = typeof optsOrH === 'function' ? optsOrH : h) };
  const pool = {
    async query(sql) {
      sqls.push(sql);
      const filtered = /published IS NOT FALSE/.test(sql) || /published_at IS NOT NULL/.test(sql);
      if (/count\(\*\)::int AS n/.test(sql)) return { rows: [{ n: filtered ? 0 : 1 }] };
      return { rows: filtered ? [] : [{ id: 'x', media_id: 'm', position: 1 }] };
    },
  };
  catalogRoutes(app, pool);
  return { routes, sqls };
}
const reply = () => { const r = {}; r.code = (c) => ((r.status = c), r); r.send = (b) => ((r.body = b), r); return r; };

test('unpublished chapters, pages and works are not exposed', async () => {
  const { routes } = setup();
  for (const [path, params] of [['/api/capitulos/:id/paginas', { id: 'c' }], ['/api/capitulos/:id', { id: 'c' }], ['/api/obras/:slug', { slug: 's' }], ['/api/obras/:slug/capitulos', { slug: 's' }]]) {
    const r = reply();
    await routes[path]({ params, query: {} }, r);
    assert.equal(r.status, 404, path);
  }
  const list = await routes['/api/obras']({ query: { q: 'abc', kind: 'manga' } }, reply());
  assert.deepEqual([list.total, list.itens.length], [0, 0]);
});
