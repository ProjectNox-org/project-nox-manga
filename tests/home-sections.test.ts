import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');

describe('home sections', () => {
  it('Novas Obras orders by immutable first_published_at, never updated_at', () => {
    const yb = read('src/lib/server/postgres.ts');
    expect(yb).toContain('ORDER BY first_published_at DESC, id DESC');
    const homeFetcher = yb.slice(yb.indexOf('export async function fetchHomeWorksFromPostgres'), yb.indexOf('export async function fetchMostReadFromPostgres'));
    expect(homeFetcher).not.toContain('updated_at DESC');
  });

  it('migration adds immutable first_published_at with backfill and trigger', () => {
    const sql = read('supabase/migrations/20261128170000_works_first_published_at.sql');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS first_published_at');
    expect(sql).toContain('COALESCE(first_published_at, created_at)');
    expect(sql).toContain('works_preserve_first_published');
    expect(sql).toContain('idx_works_first_published');
  });

  it('Em alta counts real views inside 7/30 day windows', () => {
    const t = read('src/lib/server/trending.ts');
    expect(t).toContain('viewsCte(7, 0)');
    expect(t).toContain('viewsCte(14, 7)');
    expect(t).toContain("period === 'month' ? 30 : 7");
    expect(t).toContain('viewsCte(days, 0)');
    expect(t).toContain('count(*)::int AS views');
    expect(t).toContain('previous_views');
    expect(t).toContain('period_views');
  });

  it('home renders Em alta with four filters and no Mais Lidos', () => {
    const page = read('src/routes/+page.svelte');
    const view = read('src/lib/components/HomePageView.svelte');
    expect(page).toContain('HomePageView');
    expect(view).toContain('title="Em alta"');
    expect(view).not.toContain('title="Mais Lidos"');
    expect(view).toContain("label: 'Semanal'");
    expect(view).not.toContain("label: 'Em ascensão'");
    expect(view).toContain("label: 'Mensal'");
    expect(view).toContain("label: 'Total'");
    expect(view).toContain('endpoint="/api/trending"');
  });

  it('shelf exposes accessible period filters with aria-pressed', () => {
    const shelf = read('src/lib/components/WorkShelf.svelte');
    expect(shelf).toContain('aria-pressed={activePeriod === period.key}');
    expect(shelf).toContain('selectPeriod(period.key)');
    expect(shelf).toContain('${endpoint}?period=');
    expect(shelf).toContain("role=\"group\"");
  });

  it('continue cards keep uniform height and two-line clamped title', () => {
    const view = read('src/lib/components/HomePageView.svelte');
    expect(view).toMatch(/\.continue-card \{[^}]*height: 116px/s);
    expect(view).toMatch(/\.continue-work-title \{[^}]*line-clamp: 2/s);
    expect(view).toMatch(/\.continue-work-title \{[^}]*min-height: 2\.6em/s);
  });
});
