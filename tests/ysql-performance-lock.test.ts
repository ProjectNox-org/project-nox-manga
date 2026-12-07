import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

describe('YSQL & Site Performance Lock invariants', () => {
  it('restores event.platform.env in hooks.server.ts and guards against closed PostgresReadSession reuse', () => {
    const hooks = readRepoFile('src/hooks.server.ts');
    const yugabyte = readRepoFile('src/lib/server/postgres.ts');

    expect(hooks).toContain('const previousEnv = platform?.env;');
    expect(hooks).toContain('platform.env = previousEnv;');
    expect(yugabyte).toContain('POSTGRES_BASE_ENV_KEY');
    expect(yugabyte).toContain('existingSession && !existingSession.isClosed()');
    expect(yugabyte).toContain("throw new Error('POSTGRES_READ_SESSION_CLOSED')");
  });

  it('keeps two-stage materialized CTEs for catalog search fallback and tag filtering without scanning search_text or leaking author/artist in stage 2', () => {
    const yugabyte = readRepoFile('src/lib/server/postgres.ts');
    const fallbackSlice = yugabyte.slice(
      yugabyte.indexOf('const buildFallbackSql = (searchExpr: string)'),
      yugabyte.indexOf('), paged AS MATERIALIZED', yugabyte.indexOf('const buildFallbackSql = (searchExpr: string)'))
    );

    expect(yugabyte).toContain('const buildFallbackSql = (searchExpr: string) => `WITH matched AS MATERIALIZED');
    expect(yugabyte).toContain("unnest(COALESCE(works.aliases, ARRAY[]::text[]))");
    expect(fallbackSlice).not.toContain('works.author');
    expect(fallbackSlice).not.toContain('works.artist');
    expect(yugabyte).not.toContain("translate(lower(COALESCE(works.search_text, ''))");
    expect(yugabyte).toContain('works.id = ANY(ARRAY(');
  });

  it('prevents redundant SQL round-trips on /obra/[slug], /ler/[id], and reading-history routes', () => {
    const obraServer = readRepoFile('src/routes/obra/[slug]/+page.server.ts');
    const lerServer = readRepoFile('src/routes/ler/[id]/+page.server.ts');
    const homeLoader = readRepoFile('src/lib/server/home-loader.ts');
    const meServer = readRepoFile('src/routes/me/+page.server.ts');
    const memberServer = readRepoFile('src/routes/[area=member]/+page.server.ts');
    const profileServer = readRepoFile('src/routes/u/[username]/+page.server.ts');

    expect(obraServer).toContain('work.published === true ? Number(metrics?.likes ?? 0)');
    expect(lerServer).toContain('AND NOT EXISTS (SELECT 1 FROM cs)');
    expect(profileServer).toContain('COUNT(DISTINCT c.work_id) FILTER (WHERE r.completed_at IS NOT NULL) AS completed_works');

    for (const src of [homeLoader, meServer, memberServer, profileServer]) {
      expect(src).toContain('AS chapter_catalog_id');
      expect(src).toContain('AS work_slug');
      expect(src).not.toContain('r.work_id');
    }
  });
});
