import { describe, expect, it } from 'vitest';
import { naturalCompare, parseChapterFolder, planBatch } from '../src/lib/batch-chapters';

describe('ZIP with many chapters in folders (M08-ZIP)', () => {
  it('reads the chapter number from the folder name, decimals and specials included', () => {
    expect(parseChapterFolder('Capítulo 01')).toEqual({ display: '1', special: false });
    expect(parseChapterFolder('Cap 10.5')).toEqual({ display: '10.5', special: false });
    expect(parseChapterFolder('ch_012,2')).toEqual({ display: '12.2', special: false });
    expect(parseChapterFolder('100')).toEqual({ display: '100', special: false });
    expect(parseChapterFolder('Capítulo 0')).toEqual({ display: '0', special: false });
    expect(parseChapterFolder('Capítulo 07 - O início')).toEqual({ display: '7', special: false });
    expect(parseChapterFolder('Extra 1')).toEqual({ display: '1', special: true });
    expect(parseChapterFolder('Bônus')).toEqual({ display: null, special: true });
    expect(parseChapterFolder('Vol 2 Cap 3')).toEqual({ display: null, special: false });
    expect(parseChapterFolder('Imagens')).toEqual({ display: null, special: false });
  });

  it('orders pages naturally', () => {
    expect(['10.png', '2.png', '1.png', '11.png'].sort(naturalCompare)).toEqual(['1.png', '2.png', '10.png', '11.png']);
  });

  it('proposes only the missing chapter (ZIP 1–20, site has 1–9 and 11–20)', () => {
    const groups = Array.from({ length: 20 }, (_, i) => ({ folder: `Capítulo ${String(i + 1).padStart(2, '0')}`, files: ['1.png'] }));
    const existing = Array.from({ length: 20 }, (_, i) => i + 1).filter((n) => n !== 10)
      .map((n) => ({ id: `c${n}`, display_number: String(n), chapter_kind: 'chapter', published_at: '2026-01-01' }));
    const plan = planBatch(groups, existing);
    expect(plan.filter((p) => p.status === 'novo').map((p) => p.display)).toEqual(['10']);
    expect(plan.filter((p) => p.status === 'existente')).toHaveLength(19);
    expect(plan.find((p) => p.display === '5')!.existingId).toBe('c5');
  });

  it('marks ambiguities as conflicts and lets the rest go on', () => {
    const plan = planBatch(
      [
        { folder: 'Capítulo 5', files: [1] },
        { folder: 'Cap 05', files: [1] },
        { folder: 'Fotos', files: [1] },
        { folder: 'Capítulo 6', files: [1] },
        { folder: 'Capítulo 7', files: [1] },
        { folder: 'Extra', files: [1] },
      ],
      [{ id: 'd7', display_number: '7', chapter_kind: 'chapter', published_at: null }],
      { emptyFolders: ['Capítulo 8'], rootFiles: 2 }
    );
    const by = (f: string) => plan.find((p) => p.folder === f)!;
    expect(by('Capítulo 5').status).toBe('conflito');
    expect(by('Cap 05').status).toBe('conflito');
    expect(by('Fotos').reason).toContain('sem número');
    expect(by('Capítulo 6').status).toBe('novo');
    expect(by('Capítulo 7').reason).toContain('rascunho');
    expect(by('Extra').reason).toContain('Especial sem número');
    expect(by('Capítulo 8').reason).toBe('Pasta sem imagens.');
    expect(by('(raiz do ZIP)').status).toBe('conflito');
  });

  it('does not mix a special with the regular chapter of the same number', () => {
    const plan = planBatch([{ folder: 'Extra 3', files: [1] }], [{ id: 'c3', number: 3, chapter_kind: 'chapter', published_at: '2026-01-01' }]);
    expect(plan[0].status).toBe('novo');
  });
});
