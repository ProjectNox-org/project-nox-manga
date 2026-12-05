import { describe, expect, it } from 'vitest';
import { encodeCursor, upcomingParams } from '../src/lib/importer-upcoming';

const q = (s: string) => upcomingParams(new URLSearchParams(s)) as any;

describe('importer upcoming filters (M18)', () => {
  it('defaults to obras and validates priority and order', () => {
    expect(q('').vista).toBe('obras');
    expect(q('prioridade=X').error).toBeTruthy();
    expect(q('vista=capitulos&ordem=x').error).toBeTruthy();
  });
  it('reads chapter as number or label', () => {
    expect(q('vista=capitulos&capitulo=12,5').capNum).toBe('12.5');
    expect(q('vista=capitulos&capitulo=12,5').capText).toBeNull();
    expect(q('vista=capitulos&capitulo=Extra').capText).toBe('Extra');
  });
  it('takes % and _ in the work search literally', () => {
    expect(q('obra=100%25_x').obraLike).toBe('%100\\%\\_x%');
  });
  it('accepts a cursor from encodeCursor and rejects malformed ones', () => {
    const ok = encodeCursor([0, 1, '-infinity', '2026-12-04T00:00:00.000Z', 'work:x']);
    expect(q(`depois=${ok}`).error).toBeUndefined();
    expect(q('depois=abc').error).toBeTruthy();
    expect(q(`depois=${encodeCursor([1, 2])}`).error).toBeTruthy();
  });
});
