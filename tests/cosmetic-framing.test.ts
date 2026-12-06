import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BADGE_FRAMING,
  DEFAULT_COSMETIC_FRAMING,
  getCosmeticImageStyle,
  hasCustomFraming,
  normalizeCosmeticFraming
} from '../src/lib/cosmetic-framing';

describe('cosmetic-framing', () => {
  it('returns default framing for missing or invalid inputs', () => {
    expect(normalizeCosmeticFraming(null)).toEqual(DEFAULT_COSMETIC_FRAMING);
    expect(normalizeCosmeticFraming('')).toEqual(DEFAULT_COSMETIC_FRAMING);
    expect(normalizeCosmeticFraming('{bad-json', 'contain')).toEqual(DEFAULT_BADGE_FRAMING);
  });

  it('clamps out-of-range coordinates and zoom values safely', () => {
    expect(normalizeCosmeticFraming({ x: -12, y: 140, zoom: 9, fit: 'contain' })).toEqual({
      x: 0,
      y: 100,
      zoom: 3,
      fit: 'contain'
    });
    expect(normalizeCosmeticFraming(JSON.stringify({ x: 33.333, y: 66.666, zoom: 0.1 }))).toEqual({
      x: 33.33,
      y: 66.67,
      zoom: 0.5,
      fit: 'cover'
    });
  });

  it('builds non-destructive cover and contain inline CSS', () => {
    const coverCss = getCosmeticImageStyle({ x: 25, y: 75, zoom: 1.5, fit: 'cover' });
    expect(coverCss).toContain('object-fit: cover;');
    expect(coverCss).toContain('object-position: 25% 75%;');
    expect(coverCss).toContain('transform: scale(1.5);');
    expect(coverCss).toContain('transform-origin: 25% 75%;');

    const containCss = getCosmeticImageStyle({ x: 60, y: 40, zoom: 1.25, fit: 'contain' });
    expect(containCss).toContain('object-fit: contain;');
    expect(containCss).toContain('translate(8%, -8%) scale(1.25)');
  });

  it('detects customized framing accurately', () => {
    expect(hasCustomFraming(DEFAULT_COSMETIC_FRAMING)).toBe(false);
    expect(hasCustomFraming({ x: 50, y: 50, zoom: 1, fit: 'contain' }, 'contain')).toBe(false);
    expect(hasCustomFraming({ x: 42, y: 50, zoom: 1, fit: 'cover' })).toBe(true);
    expect(hasCustomFraming({ x: 50, y: 50, zoom: 1.4, fit: 'cover' })).toBe(true);
  });
});
