import { describe, expect, it } from 'vitest';
import { filterGapWorks, gapState, imageHeadKind } from '../src/lib/importer-gaps';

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

describe('imageHeadKind (B-098)', () => {
  const bytes = (...parts: (number[] | string)[]) =>
    Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
  it('recognizes the image formats the reader serves', () => {
    expect(imageHeadKind(bytes([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(imageHeadKind(bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('png');
    expect(imageHeadKind(bytes('GIF89a'))).toBe('gif');
    expect(imageHeadKind(bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 '))).toBe('webp');
    expect(imageHeadKind(bytes([0, 0, 0, 0x1c], 'ftypavif'))).toBe('avif');
  });
  it('rejects text, empty and truncated bytes', () => {
    expect(imageHeadKind(bytes('<!doctype html>'))).toBeNull();
    expect(imageHeadKind(bytes('not found'))).toBeNull();
    expect(imageHeadKind(new Uint8Array())).toBeNull();
    expect(imageHeadKind(bytes([0x89], 'PNG'))).toBeNull();
  });
});
