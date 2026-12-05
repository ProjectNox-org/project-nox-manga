import { describe, expect, it } from 'vitest';
import { parseChapterFolder } from '../src/lib/batch-chapters';

describe('chapter number from a ZIP folder name', () => {
  it('reads common folder names', () => {
    const n = (s: string) => parseChapterFolder(s).display;
    expect(n('Capítulo 01')).toBe('1');
    expect(n('Capítulo 10')).toBe('10');
    expect(n('Cap 5')).toBe('5');
    expect(n('Cap. 12.5')).toBe('12.5');
    expect(n('c01')).toBe('1');
    expect(n('Ch. 99')).toBe('99');
    expect(n('Chapter 100')).toBe('100');
    expect(n('001')).toBe('1');
    expect(n('045')).toBe('45');
  });

  // M08-ZIP: no more guessing by folder position; a folder without a number is a conflict to resolve.
  it('does not invent a number when there is none', () => {
    expect(parseChapterFolder('Special Extra')).toEqual({ display: null, special: true });
    expect(parseChapterFolder('Bonus')).toEqual({ display: null, special: true });
  });
});
