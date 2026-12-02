export interface ClaimDeadlineOption {
  offset: number;
  label: string;
  shortDate: string;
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

export function getClaimDeadlineOptions(baseMs: number = Date.now()): ClaimDeadlineOption[] {
  const labels = ['Hoje (D+0)', 'Amanhã (D+1)', 'Em 2 dias (D+2)', 'Em 3 dias (D+3)'];
  return [0, 1, 2, 3].map((offset) => {
    const target = new Date(baseMs + offset * 86_400_000);
    const ymd = getSaoPauloDateKey(target);
    const [, mm, dd] = ymd.split('-');
    return {
      offset,
      label: labels[offset],
      shortDate: `${dd}/${mm}`,
      dueIso: `${ymd}T23:59:59-03:00`
    };
  });
}

export function isStageDueOverdue(dueAt?: string | null): boolean {
  if (!dueAt) return false;
  const dueMs = new Date(dueAt).getTime();
  return !Number.isNaN(dueMs) && dueMs < Date.now();
}

export function canExtendStageDeadline(cs: any): boolean {
  if (!cs || cs.status !== 'IN_PROGRESS' || !cs.due_at) return false;
  if (isStageDueOverdue(cs.due_at)) return false;
  return (Number(cs.extension_count) || 0) < 2;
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
