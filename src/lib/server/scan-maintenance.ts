import { executeYugabyteSql } from '$lib/server/yugabyte';

export interface ScanMaintenanceFlags {
  pause_uploads: boolean;
  pause_recruitment: boolean;
  emergency_mode: boolean;
  emergency_reason: string | null;
}

export type MaintenanceBlockResult =
  | { blocked: false; flags: ScanMaintenanceFlags }
  | {
      blocked: true;
      code: 'SCAN_EMERGENCY_MODE' | 'SCAN_UPLOADS_PAUSED' | 'SCAN_RECRUITMENT_PAUSED';
      status: number;
      message: string;
      flags: ScanMaintenanceFlags;
    };

export async function getScanMaintenanceFlags(
  scanId: string,
  platformEnv?: any
): Promise<ScanMaintenanceFlags | null> {
  if (!scanId) return null;
  try {
    const res = await executeYugabyteSql<ScanMaintenanceFlags>(
      `SELECT COALESCE(pause_uploads, false) AS pause_uploads,
              COALESCE(pause_recruitment, false) AS pause_recruitment,
              COALESCE(emergency_mode, false) AS emergency_mode,
              emergency_reason
       FROM public.scans
       WHERE id = $1
       LIMIT 1`,
      [scanId],
      platformEnv
    );
    return res.rows[0] || null;
  } catch (err: any) {
    // Allow stripped unit-test schemas that omit public.scans to continue safely
    if (err?.code === '42P01' || String(err?.message || '').includes('relation "public.scans" does not exist')) {
      return null;
    }
    throw err;
  }
}

function emergencyMessage(actionLabel: string, reason: string | null): string {
  const base = `A Scan está em Modo de Emergência (${actionLabel} bloqueados temporariamente).`;
  return reason ? `${base} Motivo: ${reason}` : base;
}

export function evaluateScanUploadsBlock(flags: ScanMaintenanceFlags | null): MaintenanceBlockResult {
  const safeFlags: ScanMaintenanceFlags = flags || {
    pause_uploads: false,
    pause_recruitment: false,
    emergency_mode: false,
    emergency_reason: null
  };

  if (safeFlags.emergency_mode) {
    return {
      blocked: true,
      code: 'SCAN_EMERGENCY_MODE',
      status: 423,
      message: emergencyMessage('uploads, envios e publicações de capítulos', safeFlags.emergency_reason),
      flags: safeFlags
    };
  }

  if (safeFlags.pause_uploads) {
    return {
      blocked: true,
      code: 'SCAN_UPLOADS_PAUSED',
      status: 423,
      message: 'Os uploads e publicações de capítulos desta Scan estão temporariamente pausados pela administração.',
      flags: safeFlags
    };
  }

  return { blocked: false, flags: safeFlags };
}

export function evaluateScanRecruitmentBlock(flags: ScanMaintenanceFlags | null): MaintenanceBlockResult {
  const safeFlags: ScanMaintenanceFlags = flags || {
    pause_uploads: false,
    pause_recruitment: false,
    emergency_mode: false,
    emergency_reason: null
  };

  if (safeFlags.emergency_mode) {
    return {
      blocked: true,
      code: 'SCAN_EMERGENCY_MODE',
      status: 403,
      message: emergencyMessage('recrutamento e novas candidaturas', safeFlags.emergency_reason),
      flags: safeFlags
    };
  }

  if (safeFlags.pause_recruitment) {
    return {
      blocked: true,
      code: 'SCAN_RECRUITMENT_PAUSED',
      status: 403,
      message: 'O recrutamento desta Scan está temporariamente pausado. Novas candidaturas não estão sendo aceitas no momento.',
      flags: safeFlags
    };
  }

  return { blocked: false, flags: safeFlags };
}

export function evaluateScanInvitesBlock(flags: ScanMaintenanceFlags | null): MaintenanceBlockResult {
  const safeFlags: ScanMaintenanceFlags = flags || {
    pause_uploads: false,
    pause_recruitment: false,
    emergency_mode: false,
    emergency_reason: null
  };

  if (safeFlags.emergency_mode) {
    return {
      blocked: true,
      code: 'SCAN_EMERGENCY_MODE',
      status: 423,
      message: emergencyMessage('geração de novos convites de equipe', safeFlags.emergency_reason),
      flags: safeFlags
    };
  }

  return { blocked: false, flags: safeFlags };
}

export async function checkScanUploadsBlocked(scanId: string, platformEnv?: any): Promise<MaintenanceBlockResult> {
  const flags = await getScanMaintenanceFlags(scanId, platformEnv);
  return evaluateScanUploadsBlock(flags);
}

export async function checkScanRecruitmentBlocked(scanId: string, platformEnv?: any): Promise<MaintenanceBlockResult> {
  const flags = await getScanMaintenanceFlags(scanId, platformEnv);
  return evaluateScanRecruitmentBlock(flags);
}

export async function checkScanInvitesBlocked(scanId: string, platformEnv?: any): Promise<MaintenanceBlockResult> {
  const flags = await getScanMaintenanceFlags(scanId, platformEnv);
  return evaluateScanInvitesBlock(flags);
}
