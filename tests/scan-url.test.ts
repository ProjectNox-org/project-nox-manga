import { describe, expect, it } from 'vitest';
import { buildScanWorkspaceUrl, isUuidString, normalizeScanSlug } from '../src/lib/scan-url';

describe('Scan friendly URLs and slug normalization', () => {
  it('normalizes accents, spaces, and punctuation into clean ASCII slugs', () => {
    expect(normalizeScanSlug('Project Nox')).toBe('project-nox');
    expect(normalizeScanSlug('Scans São Paulo & Cia!')).toBe('scans-sao-paulo-cia');
    expect(normalizeScanSlug('   ---   ')).toBe('scan');
  });

  it('guards reserved slugs deterministically', () => {
    expect(normalizeScanSlug('admin')).toBe('admin-scan');
    expect(normalizeScanSlug('api')).toBe('api-scan');
    expect(normalizeScanSlug('scan')).toBe('scan-scan');
  });

  it('builds canonical /scan/<slug> URLs and preserves extra query params', () => {
    expect(buildScanWorkspaceUrl({ id: '04872e99-37ad-4d45-aed4-35759d0eae33', slug: 'project-nox' }))
      .toBe('/scan/project-nox');

    expect(
      buildScanWorkspaceUrl(
        { id: '04872e99-37ad-4d45-aed4-35759d0eae33', slug: 'project-nox' },
        { tab: 'pipeline', stage: 'clean_redraw' }
      )
    ).toBe('/scan/project-nox?tab=pipeline&stage=clean_redraw');
  });

  it('falls back to /scan?id=<uuid> only when no slug is available', () => {
    expect(buildScanWorkspaceUrl('04872e99-37ad-4d45-aed4-35759d0eae33'))
      .toBe('/scan?id=04872e99-37ad-4d45-aed4-35759d0eae33');
    expect(isUuidString('04872e99-37ad-4d45-aed4-35759d0eae33')).toBe(true);
    expect(isUuidString('project-nox')).toBe(false);
  });
});
