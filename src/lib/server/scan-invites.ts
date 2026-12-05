import {
  findCanonicalPositionForInviteCode,
  getInviteRoleOption,
  type ScanInviteRoleCode
} from '$lib/scan-roles';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function extractInvitePositionIds(formData: FormData): {
  ids: string[];
  invalidFound: boolean;
} {
  const collected: string[] = [];
  let invalidFound = false;

  for (const raw of formData.getAll('position_ids')) {
    const str = String(raw ?? '').trim();
    if (!str) continue;
    for (const part of str.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (!isValidUuid(trimmed)) {
        invalidFound = true;
      } else {
        collected.push(trimmed);
      }
    }
  }

  const jsonPosRaw = formData.get('position_ids_json');
  if (jsonPosRaw) {
    const str = String(jsonPosRaw).trim();
    if (str) {
      try {
        const parsed = JSON.parse(str);
        if (!Array.isArray(parsed)) {
          invalidFound = true;
        } else {
          for (const item of parsed) {
            const trimmed = String(item ?? '').trim();
            if (!trimmed) continue;
            if (!isValidUuid(trimmed)) {
              invalidFound = true;
            } else {
              collected.push(trimmed);
            }
          }
        }
      } catch {
        invalidFound = true;
      }
    }
  }

  return {
    ids: Array.from(new Set(collected)),
    invalidFound
  };
}

export interface ScanPositionRow {
  id: string;
  name: string;
  description?: string | null;
  display_order?: number | null;
  is_active?: boolean | null;
}

export interface InvitePlanResult {
  ok: true;
  dbRole: 'MEMBER' | 'ADMIN';
  hours: number;
  positionIds: string[];
  canonicalCode: ScanInviteRoleCode | null;
  primaryPositionName: string | null;
}

export interface InvitePlanError {
  ok: false;
  status: 400 | 403;
  message: string;
}

/**
 * Resolves and validates invite creation parameters strictly against the caller's scan role
 * and the scan's own `scan_positions` rows. Ensures all 6 canonical invite roles work cleanly
 * without allowing privilege escalation or foreign `position_ids`.
 */
export function resolveInviteCreationPlan(params: {
  callerRole: string | null | undefined;
  rawRole: string | null | undefined;
  hoursRaw: unknown;
  submittedPositionIds: string[];
  invalidPositionIdFound?: boolean;
  scanPositions: ScanPositionRow[];
}): InvitePlanResult | InvitePlanError {
  const callerRole = String(params.callerRole || '').toUpperCase();
  if (!['OWNER', 'ADMIN'].includes(callerRole)) {
    return {
      ok: false,
      status: 403,
      message: 'Apenas o Dono ou Gerentes da Scan podem gerar convites.'
    };
  }

  if (params.invalidPositionIdFound) {
    return {
      ok: false,
      status: 400,
      message: 'Identificador de cargo editorial inválido.'
    };
  }

  const rawRole = String(params.rawRole || '').trim().toUpperCase();
  if (rawRole === 'OWNER') {
    return {
      ok: false,
      status: 403,
      message: 'Não é permitido convidar diretamente como Dono da Scan.'
    };
  }

  const resolved = getInviteRoleOption(rawRole, params.submittedPositionIds.length > 0);
  if (!resolved) {
    return {
      ok: false,
      status: 400,
      message: 'Cargo de convite inválido. Escolha um dos cargos editoriais da Scan ou Gerente.'
    };
  }

  if (resolved.dbRole === 'ADMIN' && callerRole !== 'OWNER') {
    return {
      ok: false,
      status: 403,
      message: 'Somente o Dono da Scan pode criar convites para Gerente.'
    };
  }

  const ownedPositionIds = new Set(params.scanPositions.map((p) => p.id));
  for (const submittedId of params.submittedPositionIds) {
    if (!ownedPositionIds.has(submittedId)) {
      return {
        ok: false,
        status: 400,
        message: 'Um ou mais cargos selecionados não pertencem a esta scan.'
      };
    }
  }

  const parsedHours = parseInt(String(params.hoursRaw ?? '24'), 10);
  const hours = Number.isFinite(parsedHours) ? Math.min(Math.max(parsedHours, 1), 720) : 24;

  let finalPositionIds = [...params.submittedPositionIds];
  let primaryPositionName: string | null = null;
  let canonicalCode: ScanInviteRoleCode | null = null;

  if (resolved.kind === 'CANONICAL') {
    canonicalCode = resolved.option.code;
    if (resolved.option.canonicalPositionName) {
      const matched = findCanonicalPositionForInviteCode(
        resolved.option.code,
        params.scanPositions
      );
      if (matched) {
        finalPositionIds = Array.from(new Set([matched.id, ...finalPositionIds]));
        primaryPositionName = matched.name;
      } else {
        primaryPositionName = resolved.option.canonicalPositionName;
      }
    }
  }

  return {
    ok: true,
    dbRole: resolved.dbRole,
    hours,
    positionIds: finalPositionIds,
    canonicalCode,
    primaryPositionName
  };
}

export function validateReviewApplicationRole(params: {
  callerRole: string | null | undefined;
  action: string | null | undefined;
  addToTeam: boolean;
  initialRole: string | null | undefined;
}): { ok: true; initialRole: 'MEMBER' | 'ADMIN' } | { ok: false; status: 400 | 403; message: string } {
  const action = String(params.action || '').trim().toUpperCase();
  if (action !== 'APPROVE' || !params.addToTeam) {
    return { ok: true, initialRole: 'MEMBER' };
  }

  const rawRole = String(params.initialRole || 'MEMBER').trim().toUpperCase();
  if (!['MEMBER', 'ADMIN'].includes(rawRole)) {
    return {
      ok: false,
      status: 400,
      message: 'Nível de acesso inicial inválido. Escolha Staff ou Gerente da Scan.'
    };
  }

  const callerRole = String(params.callerRole || '').toUpperCase();
  if (rawRole === 'ADMIN' && callerRole !== 'OWNER') {
    return {
      ok: false,
      status: 403,
      message: 'Apenas o Dono da Scan pode aprovar um candidato diretamente como Gerente.'
    };
  }

  return { ok: true, initialRole: rawRole as 'MEMBER' | 'ADMIN' };
}

export function enrichInvitesWithPositions<
  T extends { position_id?: string | null; position_ids?: unknown; [key: string]: any }
>(invites: T[], scanPositions: Array<{ id: string; name: string }>): Array<T & { positions: Array<{ id: string; name: string }> }> {
  const byId = new Map(scanPositions.map((p) => [p.id, { id: p.id, name: p.name }]));
  return (invites || []).map((inv) => {
    const rawIds: string[] = Array.from(
      new Set(
        [
          ...(Array.isArray(inv.position_ids) ? inv.position_ids : []),
          ...(inv.position_id ? [inv.position_id] : [])
        ].filter((id): id is string => typeof id === 'string' && id.length > 0)
      )
    );
    const resolved = rawIds
      .map((id) => byId.get(id))
      .filter((p): p is { id: string; name: string } => Boolean(p));
    return {
      ...inv,
      positions: resolved
    };
  });
}
