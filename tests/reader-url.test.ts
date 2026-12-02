import { describe, expect, it } from 'vitest';
import { chapterReaderHref, chapterUrlSlug } from '../src/lib/chapter-identity';

describe('Friendly Reader URLs and chapter slug generation', () => {
  it('formats standard, decimal, and zero chapters cleanly', () => {
    expect(chapterUrlSlug({ display_number: '10', chapter_kind: 'chapter' })).toBe('capitulo-10');
    expect(chapterUrlSlug({ display_number: '10.5', chapter_kind: 'chapter' })).toBe('capitulo-10-5');
    expect(chapterUrlSlug({ display_number: '0', chapter_kind: 'chapter' })).toBe('capitulo-0');
    expect(chapterUrlSlug({ display_number: 'Escolha e traicao', chapter_kind: 'chapter' })).toBe('capitulo-escolha-e-traicao');
  });

  it('formats special chapters, prologues, epilogues, and extras cleanly', () => {
    expect(chapterUrlSlug({ display_number: '', title: 'Prólogo', chapter_kind: 'special' })).toBe('prologo');
    expect(chapterUrlSlug({ display_number: '', title: 'Epílogo', chapter_kind: 'special' })).toBe('epilogo');
    expect(chapterUrlSlug({ display_number: '', title: 'One-shot', chapter_kind: 'special' })).toBe('one-shot');
    expect(chapterUrlSlug({ display_number: '2', title: '', chapter_kind: 'special' })).toBe('extra-2');
  });

  it('includes edition/language qualifiers and short id disambiguation on collisions', () => {
    expect(
      chapterUrlSlug({ display_number: '12', chapter_kind: 'chapter', edition: 'Colorido' })
    ).toBe('capitulo-12-colorido');

    expect(
      chapterUrlSlug({ id: '6311df43-3b9a-58a0-871f-ccdbd1783c00', display_number: '12', chapter_kind: 'chapter' }, true)
    ).toBe('capitulo-12--6311df');
  });

  it('builds /ler/<workSlug>/<chapterSlug> when work slug is present and preserves UUID fallback', () => {
    expect(
      chapterReaderHref({ id: '6311df43-3b9a-58a0-871f-ccdbd1783c00', display_number: '10', chapter_kind: 'chapter' }, '', 'ceu-distante')
    ).toBe('/ler/ceu-distante/capitulo-10');

    expect(
      chapterReaderHref('6311df43-3b9a-58a0-871f-ccdbd1783c00', '?preview=1')
    ).toBe('/ler/6311df43-3b9a-58a0-871f-ccdbd1783c00?preview=1');
  });
});
