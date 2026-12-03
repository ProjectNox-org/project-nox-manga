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
    const res = await call('solo leveling', 'MODERATOR');
    expect(res.status).toBe(403);
    expect(executeYugabyteSql).not.toHaveBeenCalled();
  });

  it('reports a catalog failure as 500, never as "no matching work"', async () => {
    sqlFailure = new Error('canceling statement due to statement timeout');
    const res = await call('solo leveling');
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe('Falha ao consultar o catálogo');
    expect(JSON.stringify(body)).not.toContain('statement timeout');
  });

  it('finds the canonical work by its accent-free slug and ranks with the slug parameters', async () => {
    executeYugabyteSql
      .mockResolvedValueOnce({
        rows: [{ id: '900ca539', title: 'Upando Sozinho', slug: 'solo-leveling', cover_id: null, importer_work_mappings: null }],
      })
      .mockResolvedValueOnce({ rows: [] });
    const res = await call('Sólo  Leveling!');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.candidates[0]).toMatchObject({ title: 'Upando Sozinho', existsInNox: true });
    const [sql, params] = executeYugabyteSql.mock.calls[0];
    expect(sql).toContain('ORDER BY');
    expect(params).toContain('solo-leveling');
    expect(params).toContain('%solo-leveling%');
  });

  it('accepts only the exact adapter hosts for pasted URLs', async () => {
    executeYugabyteSql.mockResolvedValue({ rows: [] });
    const ok = await (await call('https://www.mangaflix.net/obra/solo-leveling')).json();
    expect(ok).toMatchObject({ isUrl: true, candidates: [{ provider: 'mangaflix', sourceWorkId: 'solo-leveling' }] });

    executeYugabyteSql.mockResolvedValue({ rows: [] });
    const spoofed = await (await call('https://mangaflix.net.evil.example/obra/x')).json();
    expect(spoofed.isUrl).toBe(false);
    expect(spoofed.candidates.every((c: any) => c.provider !== 'kuro')).toBe(true);
  });
});
