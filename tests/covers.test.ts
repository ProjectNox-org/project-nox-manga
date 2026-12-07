import { describe, expect, it } from 'vitest';
import { resolveCoverUrl, resolveOriginalCoverUrl } from '../src/lib/covers';

describe('cover URL resolution', () => {
  it('uses a single versioned cache key for cover derivatives', () => {
    expect(resolveCoverUrl('11111111-1111-4111-8111-111111111111', null, null, { size: 'thumb' }))
      .toBe('/media/11111111-1111-4111-8111-111111111111?v=4&w=325');
    expect(resolveCoverUrl('abc', null, null, { size: 'hero' })).toBe('/media/abc?v=4&w=650');
  });

  it('removes only derivative parameters when falling back to the original', () => {
    expect(resolveOriginalCoverUrl('/media/abc?size=thumb&v=3'))
      .toBe('/media/abc');
    expect(resolveOriginalCoverUrl('/media/abc?size=hero&v=3&download=1')).toBe('/media/abc?download=1');
  });
});
