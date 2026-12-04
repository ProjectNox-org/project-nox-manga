import { describe, expect, it } from 'vitest';
import { filterGapWorks, gapState } from '../src/lib/importer-gaps';

const w = (id: string, title: string, gaps: number, reconciling = 0, blocked = 0) =>
  ({ work_id: id, title, slug: id, gaps, reconciling, blocked, specials: 0, first_missing: [] });
const works = [w('a', 'Árvore', 0), w('b', 'Banco', 3, 3), w('c', 'Céu', 2, 0, 1), w('d', 'Dado', 5)];

describe('gap filters (M19)', () => {
  it('splits analyzed works into consistent groups', () => {
    const ids = (f: any, q = '') => filterGapWorks(works, f, q).map((x) => x.work_id);
    expect(ids('todas')).toHaveLength(4);
    expect(ids('saudaveis')).toEqual(['a']);
    expect(ids('lacunas')).toEqual(['c', 'd', 'b']); // blocked first, then most gaps without a task
    expect(ids('reconciliando')).toEqual(['b']);
    expect(ids('irresolviveis')).toEqual(['c']);
    expect(ids('todas', 'arvore')).toEqual(['a']);
  });

  it('labels a gap by the task that would fill it', () => {
    expect(gapState('RETRY_WAIT').key).toBe('reconciliando');
    expect(gapState('BLOCKED').key).toBe('irresolvivel');
    expect(gapState(null).label).toContain('sem tarefa');
    expect(gapState('DONE').label).toContain('leitor não tem');
  });
});
