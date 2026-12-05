import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// nginx (nox-origem) returns 404 for /api/internal/*: browser code must use /api/admin/* instead.
function svelteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? svelteFiles(p) : p.endsWith('.svelte') ? [p] : [];
  });
}

describe('browser never calls /api/internal', () => {
  it('no .svelte file references /api/internal/', () => {
    const hits = svelteFiles('src').filter((f) =>
      readFileSync(f, 'utf8').split('\n').some((l) => l.includes('/api/internal/') && !l.trim().startsWith('//'))
    );
    expect(hits).toEqual([]);
  });
});
