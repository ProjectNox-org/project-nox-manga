export interface ClaimDeadlineOption {
  offset: number;
  label: string;
  shortDate: string;
  fullDate: string;
  dueIso: string;
}

export function getSaoPauloDateKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function addDaysToYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split('-').map((n) => Number(n));
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays, 15, 0, 0));
  return getSaoPauloDateKey(dt);
}

function formatYmdToBr(ymd: string): { shortDate: string; fullDate: string } {
  const [yyyy, mm, dd] = ymd.split('-');
  return {
    shortDate: `${dd}/${mm}`,
    fullDate: `${dd}/${mm}/${yyyy}`
  };
}

export function getClaimDeadlineOptions(baseMs: number = Date.now()): ClaimDeadlineOption[] {
  const labels = ['Hoje (D+0)', 'Amanhã (D+1)', 'Em 2 dias (D+2)', 'Em 3 dias (D+3)'];
  const baseYmd = getSaoPauloDateKey(new Date(baseMs));
  return [0, 1, 2, 3].map((offset) => {
    const ymd = addDaysToYmd(baseYmd, offset);
    const { shortDate, fullDate } = formatYmdToBr(ymd);
    return {
      offset,
      label: labels[offset],
      shortDate,
      fullDate,
      dueIso: `${ymd}T23:59:59-03:00`
    };
  });
}

export function isStageDueOverdue(dueAt?: string | null): boolean {
  if (!dueAt) return false;
  const dueMs = new Date(dueAt).getTime();
  return !Number.isNaN(dueMs) && dueMs < Date.now();
}

export function getStageDeadlineBounds(cs: any): {
  anchorYmd: string;
  anchorBr: string;
  maxYmd: string;
  maxBr: string;
  currentYmd: string | null;
  currentBr: string | null;
} {
  const anchorRaw = cs?.claimed_at || cs?.created_at;
  const anchorDate = anchorRaw ? new Date(anchorRaw) : new Date();
  const safeAnchor = Number.isNaN(anchorDate.getTime()) ? new Date() : anchorDate;
  const anchorYmd = getSaoPauloDateKey(safeAnchor);
  const maxYmd = addDaysToYmd(anchorYmd, 3);

  let currentYmd: string | null = null;
  if (cs?.due_at) {
    const dueDate = new Date(cs.due_at);
    if (!Number.isNaN(dueDate.getTime())) {
      currentYmd = getSaoPauloDateKey(dueDate);
    }
  }

  return {
    anchorYmd,
    anchorBr: formatYmdToBr(anchorYmd).fullDate,
    maxYmd,
    maxBr: formatYmdToBr(maxYmd).fullDate,
    currentYmd,
    currentBr: currentYmd ? formatYmdToBr(currentYmd).fullDate : null
  };
}

export function getExtendDeadlineOptions(cs: any): ClaimDeadlineOption[] {
  if (!cs || cs.status !== 'IN_PROGRESS' || !cs.due_at) return [];
  if (isStageDueOverdue(cs.due_at)) return [];

  const bounds = getStageDeadlineBounds(cs);
  if (!bounds.currentYmd) return [];

  const options: ClaimDeadlineOption[] = [];
  for (let offset = 1; offset <= 3; offset++) {
    const candidateYmd = addDaysToYmd(bounds.anchorYmd, offset);
    if (candidateYmd > bounds.currentYmd && candidateYmd <= bounds.maxYmd) {
      const { shortDate, fullDate } = formatYmdToBr(candidateYmd);
      options.push({
        offset,
        label: offset === 3 ? 'Limite máximo (D+3 da assunção)' : `D+${offset} a partir da assunção`,
        shortDate,
        fullDate,
        dueIso: `${candidateYmd}T23:59:59-03:00`
      });
    }
  }
  return options;
}

export function canExtendStageDeadline(cs: any): boolean {
  return getExtendDeadlineOptions(cs).length > 0;
}

export function getExtensionBlockedReason(cs: any): string | null {
  if (!cs || cs.status !== 'IN_PROGRESS') return 'Disponível apenas para etapas em andamento.';
  if (!cs.due_at) return 'Esta etapa não possui prazo registrado.';
  if (isStageDueOverdue(cs.due_at)) return 'O prazo já expirou e não pode mais ser prorrogado.';
  if (getExtendDeadlineOptions(cs).length === 0) {
    return 'O prazo já atingiu o teto máximo absoluto de 3 dias corridos (D+3) a partir da assunção.';
  }
  return null;
}

export function formatBrtDate(dateInput?: string | null): string | null {
  if (!dateInput) return null;
  const parsed = new Date(dateInput);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).format(parsed);
}

export function formatBrtShortDeadline(dueAt?: string | null): string | null {
  if (!dueAt) return null;
  const parsed = new Date(dueAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit'
  }).format(parsed);
}

export function sanitizeSafeHttpUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}
