import { describe, expect, it } from 'vitest';
import { contrastLabel, contrastRatio, relativeLuminance } from '../src/lib/color-contrast';

describe('color contrast (WCAG 2.x)', () => {
  it('black on white is 21:1', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
  });

  it('same colour is 1:1', () => {
    expect(contrastRatio('#336699', '#336699')).toBeCloseTo(1, 5);
  });

  it('#777777 on white is about 4.48 and only fits large text', () => {
    const ratio = contrastRatio('#777777', '#ffffff') as number;
    expect(ratio).toBeCloseTo(4.48, 2);
    expect(contrastLabel(ratio)).toBe('Só texto grande');
  });

  it('invalid hex returns null instead of a number', () => {
    expect(relativeLuminance('red')).toBeNull();
    expect(relativeLuminance('#fff')).toBeNull();
    expect(contrastRatio('#ggggg0', '#ffffff')).toBeNull();
  });
});
