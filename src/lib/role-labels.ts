/**
 * Shared site role labels, title definitions, and hierarchy metadata.
 * Pure display/metadata helpers; authoritative access control lives in $lib/server/admin-rbac.
 */

export type CanonicalSiteRole = 'ADMIN' | 'MODERATOR' | 'STAFF_SITE' | 'USER';

// Global panel permission policy (owner decision 2026-12-03, OBS-007). Líder (ADMIN) > Moderador (MODERATOR)
// > Staff (STAFF_SITE/EDITOR). MODERATOR is a global administrator just below the Líder; GERENTE is a
// Scan-internal role and is deliberately absent. Owner-only operations keep checking role === 'ADMIN'.
/** Editorial and operational work: works, chapters, tags, shop, Importer, staff previews, reports. */
export const SITE_STAFF_ROLES = ['ADMIN', 'MODERATOR', 'STAFF_SITE', 'EDITOR'] as const;
/** Global administration: health, rankings, members and staff management, moderation, ticket overrides. */
export const SITE_ADMIN_ROLES = ['ADMIN', 'MODERATOR'] as const;
export const isSiteStaffRole = (role?: string | null) => (SITE_STAFF_ROLES as readonly string[]).includes(role || '');
export const isSiteAdminRole = (role?: string | null) => (SITE_ADMIN_ROLES as readonly string[]).includes(role || '');

export interface SiteTitleDefinition {
  id: 'site_leader' | 'site_moderator' | 'site_staff';
  name: string;
  description: string;
  role: 'ADMIN' | 'MODERATOR' | 'STAFF_SITE';
  tier: 'mitica' | 'epica' | 'rara';
}

export const SITE_TITLE_DEFINITIONS: readonly SiteTitleDefinition[] = [
  {
    id: 'site_leader',
    name: 'Líder',
    description: 'Liderança executiva e governança integral do Project Nox.',
    role: 'ADMIN',
    tier: 'mitica'
  },
  {
    id: 'site_moderator',
    name: 'Moderador',
    description: 'Responsável pela moderação comunitária, denúncias e supervisão operacional.',
    role: 'MODERATOR',
    tier: 'epica'
  },
  {
    id: 'site_staff',
    name: 'Staff do Site',
    description: 'Equipe operacional e editorial responsável por catálogo, capítulos e suporte.',
    role: 'STAFF_SITE',
    tier: 'rara'
  }
];

export function normalizeSiteRole(rawRole?: string | null): CanonicalSiteRole {
  const upper = String(rawRole || '').trim().toUpperCase();
  if (upper === 'ADMIN') return 'ADMIN';
  if (upper === 'MODERATOR') return 'MODERATOR';
  if (upper === 'STAFF_SITE' || upper === 'EDITOR' || upper === 'GERENTE') return 'STAFF_SITE';
  return 'USER';
}

export function getSiteRoleLabel(rawRole?: string | null): string {
  switch (normalizeSiteRole(rawRole)) {
    case 'ADMIN':
      return 'Líder';
    case 'MODERATOR':
      return 'Moderador';
    case 'STAFF_SITE':
      return 'Staff do Site';
    default:
      return 'Leitor';
  }
}

export function getDefaultSiteTitleForRole(
  rawRole?: string | null,
  suspended = false
): SiteTitleDefinition | null {
  if (suspended) return null;
  const canonical = normalizeSiteRole(rawRole);
  if (canonical === 'USER') return null;
  return SITE_TITLE_DEFINITIONS.find((entry) => entry.role === canonical) || null;
}

export function isSiteTitleEligible(
  rawRole?: string | null,
  suspended = false,
  siteTitleId?: string | null
): boolean {
  if (suspended || !siteTitleId) return false;
  const def = getDefaultSiteTitleForRole(rawRole, suspended);
  return Boolean(def && def.id === siteTitleId);
}

export function resolveActiveSiteTitle(
  rawRole?: string | null,
  suspended = false,
  equippedSiteTitleId?: string | null
): SiteTitleDefinition | null {
  if (!equippedSiteTitleId) return null;
  if (!isSiteTitleEligible(rawRole, suspended, equippedSiteTitleId)) return null;
  return getDefaultSiteTitleForRole(rawRole, suspended);
}
