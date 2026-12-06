import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchCatalogFromYugabyte: vi.fn()
}));

vi.mock('$lib/server/yugabyte', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/server/yugabyte')>();
  return {
    ...actual,
    fetchCatalogFromYugabyte: mocks.fetchCatalogFromYugabyte
  };
});

import {
  parseNginxServerLocations,
  resolveNginxLocationForPath,
  validateNoxOriginRouting
} from '../src/lib/server/nginx-routing';
import { GET as getWorks } from '../src/routes/api/works/+server';

const NGINX_CONF_PATH = path.resolve('infra/nginx/nox-origem.conf');

describe('Nginx origin routing for /api/works and sibling APIs', () => {
  it('routes /api/works and SvelteKit-owned API endpoints to 127.0.0.1:4322 while preserving nox-api 127.0.0.1:3000 routes', () => {
    const conf = fs.readFileSync(NGINX_CONF_PATH, 'utf8');
    const result = validateNoxOriginRouting(conf);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.resolved['/api/works']).toBe('http://127.0.0.1:4322');
    expect(result.resolved['/api/works/11111111-1111-4111-8111-111111111111/rating']).toBe('http://127.0.0.1:4322');
    expect(result.resolved['/api/releases']).toBe('http://127.0.0.1:4322');
    expect(result.resolved['/api/shop/purchase']).toBe('http://127.0.0.1:4322');
    expect(result.resolved['/api/shop/equip']).toBe('http://127.0.0.1:4322');
    expect(result.resolved['/api/upload']).toBe('http://127.0.0.1:4322');
    expect(result.resolved['/api/upload/discard']).toBe('http://127.0.0.1:4322');
    expect(result.resolved['/api/invite']).toBe('http://127.0.0.1:4322');
    expect(result.resolved['/api/obras']).toBe('http://127.0.0.1:3000');
    expect(result.resolved['/media/11111111-1111-4111-8111-111111111111']).toBe('http://127.0.0.1:3000');
  });
  it('detects regression when location = /api/shop/equip is removed and it falls back to nox-api (127.0.0.1:3000)', () => {
    const conf = fs.readFileSync(NGINX_CONF_PATH, 'utf8');
    const brokenConf = conf.replace(/location\s*=\s*\/api\/shop\/equip\s*\{[\s\S]*?\n\s*\}\n/, '');
    const locations = parseNginxServerLocations(brokenConf);
    expect(resolveNginxLocationForPath(locations, '/api/shop/equip')?.proxyPass).toBe('http://127.0.0.1:3000');
    const result = validateNoxOriginRouting(brokenConf);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('/api/shop/equip') && e.includes('127.0.0.1:3000'))).toBe(true);
  });

  it('detects regression when location = /api/works is removed and /api/works falls back to nox-api (127.0.0.1:3000)', () => {
    const conf = fs.readFileSync(NGINX_CONF_PATH, 'utf8');
    const brokenConf = conf.replace(/location\s*=\s*\/api\/works\s*\{[\s\S]*?\n\s*\}\n/, '');
    const locations = parseNginxServerLocations(brokenConf);

    expect(resolveNginxLocationForPath(locations, '/api/works')?.proxyPass).toBe('http://127.0.0.1:3000');
    const result = validateNoxOriginRouting(brokenConf);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('/api/works') && e.includes('127.0.0.1:3000'))).toBe(true);
    // Dynamic rating route must still remain intact
    expect(result.resolved['/api/works/11111111-1111-4111-8111-111111111111/rating']).toBe('http://127.0.0.1:4322');
  });
});

describe('GET /api/works SvelteKit endpoint schema and WorkShelf query parameters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns valid WorkShelf JSON schema for sort=latest with include_total=false', async () => {
    mocks.fetchCatalogFromYugabyte.mockResolvedValueOnce({
      works: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          slug: 'obra-exemplo',
          title: 'Obra Exemplo',
          kind: 'MANGA',
          status: 'ONGOING',
          published: true,
          cover_id: '22222222-2222-4222-8222-222222222222'
        }
      ],
      total: 0,
      hasMore: true,
      isDegraded: false
    });

    const res = await getWorks({
      url: new URL('https://projectnox.org/api/works?sort=latest&offset=12&limit=12&include_total=false'),
      platform: { env: {} }
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('public');
    const body = await res.json();
    expect(Array.isArray(body.works)).toBe(true);
    expect(body.works).toHaveLength(1);
    expect(body.works[0]).toMatchObject({
      id: '11111111-1111-4111-8111-111111111111',
      slug: 'obra-exemplo',
      title: 'Obra Exemplo'
    });
    expect(body.hasMore).toBe(true);
    expect('total' in body).toBe(false);
    expect(mocks.fetchCatalogFromYugabyte).toHaveBeenCalledWith(
      { q: undefined, sort: 'recentes', limit: 12, offset: 12, includeTotal: false },
      {}
    );
  });

  it('returns total when include_total=true and maps sort=popular to views', async () => {
    mocks.fetchCatalogFromYugabyte.mockResolvedValueOnce({
      works: [{ id: '33333333-3333-4333-8333-333333333333', slug: 'top-obra', title: 'Top Obra' }],
      total: 150,
      hasMore: true,
      isDegraded: false
    });

    const res = await getWorks({
      url: new URL('https://projectnox.org/api/works?sort=popular&offset=0&limit=1&include_total=true'),
      platform: { env: {} }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(150);
    expect(body.hasMore).toBe(true);
    expect(mocks.fetchCatalogFromYugabyte).toHaveBeenCalledWith(
      { q: undefined, sort: 'views', limit: 1, offset: 0, includeTotal: true },
      {}
    );
  });

  it('returns controlled HTTP 503 with private no-store when catalog query is degraded', async () => {
    mocks.fetchCatalogFromYugabyte.mockResolvedValueOnce({
      works: [],
      total: 0,
      hasMore: false,
      isDegraded: true
    });

    const res = await getWorks({
      url: new URL('https://projectnox.org/api/works?limit=1'),
      platform: { env: {} }
    });

    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });
});
