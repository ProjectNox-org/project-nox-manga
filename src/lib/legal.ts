export const TERMS_VERSION = '2026-12-07';
export const PRIVACY_VERSION = '2026-12-07';
export const LEGAL_LAST_UPDATED = '7 de dezembro de 2026';

/**
 * Checks whether an authenticated member needs to accept an updated Terms of Use version.
 * Routine logins never require re-acceptance unless the published TERMS_VERSION changes.
 */
export function needsTermsReacceptance(
  acceptedVersion: string | null | undefined,
  requiredVersion: string = TERMS_VERSION
): boolean {
  const normalized = typeof acceptedVersion === 'string' ? acceptedVersion.trim() : '';
  return normalized !== requiredVersion;
}
