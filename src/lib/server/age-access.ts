import type { AgeStatus } from '$lib/preferences';
import { executePostgresSql } from '$lib/server/postgres';

/**
 * Resolve o estado etário no servidor dando precedência ao perfil autenticado
 * no banco (impede burla por cookie quando o usuário é MINOR) antes do cookie.
 */
export async function resolveServerAgeStatus(
  locals: any,
  cookies: any,
  platformEnv?: any
): Promise<AgeStatus> {
  const cachedProfileStatus = locals?.sessionCache?.profile?.age_status;
  if (cachedProfileStatus === 'ADULT' || cachedProfileStatus === 'MINOR') {
    return cachedProfileStatus;
  }

  if (locals?.user?.id) {
    try {
      const mem = await executePostgresSql<{ age_status?: string | null }>(
        `SELECT age_status FROM members WHERE id = $1 LIMIT 1;`,
        [locals.user.id],
        platformEnv
      );
      const dbStatus = mem.rows?.[0]?.age_status;
      if (dbStatus === 'ADULT' || dbStatus === 'MINOR') {
        return dbStatus;
      }
    } catch {
      // Falha de leitura de perfil não deve quebrar a rota; segue para fallback de cookie.
    }
  }

  const rawCookie = cookies?.get?.('nox-age-status');
  if (rawCookie === 'ADULT' || rawCookie === 'MINOR') {
    return rawCookie;
  }

  return 'UNKNOWN';
}

export function isAdultAccessAuthorized(ageStatus: AgeStatus): boolean {
  return ageStatus === 'ADULT';
}
