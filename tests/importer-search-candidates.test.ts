import { beforeEach, describe, expect, it, vi } from 'vitest';

const executeYugabyteSql = vi.fn();
// Thrown outside vi.fn: vitest 5 flags a rejected vi.fn result as unhandled even when the caller catches it.
let sqlFailure: Error | null = null;
vi.mock('$lib/server/yugabyte', () => ({
  executeYugabyteSql: async (...args: any[]) => {
    if (sqlFailure) throw sqlFailure;
    return executeYugabyteSql(...args);
  },
}));

import { GET } from '../src/routes/api/internal/importer/search-candidates/+server';

const call = (q: string, role = 'ADMIN') =>
  GET({
    url: new URL(`https://nox.invalid/api/internal/importer/search-candidates?q=${encodeURIComponent(q)}`),
    locals: { user: { id: 'u1' }, role },
    platform: { env: {} },
  } as any);

beforeEach(() => {
  executeYugabyteSql.mockReset();
  sqlFailure = null;
});

describe('importer priority search (B-010)', () => {
  it('answers 403 to a role outside the importer priority policy instead of an empty list', async () => {
    const res = await call('solo leveling', 'GERENTE');
    expect(res.status).toBe(403);
    expect(executeYugabyteSql).not.toHaveBeenCalled();
  });

  it('reports a catalog failure as 500, never as "no matching work"', async () => {
    sqlFailure = new Error('canceling statement due to statement timeout');
    const res = await call('solo leveling');
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('Falha ao consultar o catálogo. Tente novamente.');
    expect(JSON.stringify(body)).not.toContain('statement timeout');
  });

  it('finds the canonical work by its accent-free slug and ranks with the slug parameters', async () => {
    executeYugabyteSql.mockResolvedValueOnce({
      rows: [{ id: '900ca539', title: 'Upando Sozinho', slug: 'solo-leveling', cover_id: null, chapters: 204, sources: ['manhastro'], prioritized: false }],
    });
    const res = await call('Sólo  Leveling!');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.candidates[0]).toMatchObject({ workId: '900ca539', title: 'Upando Sozinho', chapters: 204 });
    const [sql, params] = executeYugabyteSql.mock.calls[0];
    expect(sql).toContain('ORDER BY');
    // M16: slug and accent-free lower-case forms (production has no unaccent extension)
    expect(params).toEqual(['Sólo  Leveling!', 'solo-leveling', 'solo  leveling!']);
  });

  it('M16: never invents a work; a typo falls back to trigram suggestions', async () => {
    executeYugabyteSql.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    const none = await (await call('nxqa inexistente')).json();
    expect(none.candidates).toEqual([]);
    expect(none.error).toMatch(/Nenhuma obra do catálogo corresponde a "nxqa inexistente"/);
    expect(executeYugabyteSql.mock.calls[1][0]).toContain('<% w.search_text');
  });

  it('accepts only the exact adapter hosts for pasted URLs and resolves them through the mappings', async () => {
    executeYugabyteSql
      .mockResolvedValueOnce({ rows: [{ id: 'mangaflix', name: 'MangaFlix', base_url: 'https://mangaflix.net', enabled: true, status: 'ACTIVE' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'w1', title: 'Obra', slug: 'obra', cover_id: null, chapters: 3, sources: ['mangaflix'], prioritized: false, source_work_id: 'solo-leveling', rank: 1 }] });
    const ok = await (await call('https://www.mangaflix.net/obra/solo-leveling')).json();
    expect(ok).toMatchObject({ isUrl: true, candidates: [{ workId: 'w1', matchedBy: 'mangaflix · id solo-leveling' }] });
    expect(executeYugabyteSql.mock.calls[1][1]).toEqual(['mangaflix', ['solo-leveling', 'obra', 'https://www.mangaflix.net/obra/solo-leveling']]);

    executeYugabyteSql.mockReset();
    executeYugabyteSql.mockResolvedValueOnce({ rows: [{ id: 'mangaflix', name: 'MangaFlix', base_url: 'https://mangaflix.net', enabled: true, status: 'ACTIVE' }] });
    const spoofed = await (await call('https://mangaflix.net.evil.example/obra/x')).json();
    expect(spoofed).toMatchObject({ isUrl: true, candidates: [], error: expect.stringMatching(/Domínio não suportado \(mangaflix\.net\.evil\.example\)/) });
    // only the source list was read: no catalog lookup for a domain the Importer does not read
    expect(executeYugabyteSql).toHaveBeenCalledTimes(1);
  });
});
