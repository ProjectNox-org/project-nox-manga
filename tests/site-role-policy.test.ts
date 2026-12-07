import { describe, expect, it } from 'vitest';
import { isSiteAdminRole, isSiteStaffRole } from '../src/lib/role-labels';

// Owner decision 2026-12-03 (OBS-007): Moderador is a global administrator just below the Líder.
describe('global panel role policy', () => {
  it('gives editorial and operational access to Líder, Moderador and Staff only', () => {
    for (const r of ['ADMIN', 'MODERATOR', 'STAFF_SITE']) expect(isSiteStaffRole(r)).toBe(true);
    for (const r of ['EDITOR', 'GERENTE', 'USER', 'SCAN_PARTNER', '', null, undefined]) expect(isSiteStaffRole(r)).toBe(false);
  });

  it('gives global administration to Líder and Moderador, never to Staff or a Scan Gerente', () => {
    expect(isSiteAdminRole('ADMIN')).toBe(true);
    expect(isSiteAdminRole('MODERATOR')).toBe(true);
    for (const r of ['STAFF_SITE', 'EDITOR', 'GERENTE', 'USER', null]) expect(isSiteAdminRole(r)).toBe(false);
  });
});
