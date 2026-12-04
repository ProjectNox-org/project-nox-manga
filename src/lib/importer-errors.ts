// Importer V3 error rules shared by the Erros tab endpoint, its retry actions and the snapshot counters (M14).

// An error is a BLOCKED task, or a RETRY_WAIT task that failed at least once. Monitoring CATALOG tasks also sit in
// RETRY_WAIT with no reason and 0 attempts as their schedule (65,113 in production, 2026-12-04): they are not errors.
export const ERROR_TASK_SQL = `(t.state = 'BLOCKED' OR (t.state = 'RETRY_WAIT' AND (t.reason IS NOT NULL OR t.attempts > 0)))`;

// Reasons the Importer itself never wakes from BLOCKED (project-nox-importer src/lite/repository.ts wakeCatalogBlocked):
// replaying them can duplicate an upload whose outcome is unknown or collide with a published chapter.
export const UNSAFE_REASON_PREFIXES = [
  'UPLOAD_OUTCOME_UNKNOWN',
  'CHAPTER_DISPLAY_NUMBER',
  'CHAPTER_NUMBER_COLLISION',
  'SOURCE_PAGE_MANIFEST_CHANGED_AFTER_PARTIAL_STORAGE',
  'PARTIAL_UPLOAD_SOURCE_ROUTE_UNAVAILABLE',
] as const;

export const UNSAFE_REASON_SQL = `(${UNSAFE_REASON_PREFIXES.map((p) => `coalesce(t.reason, '') LIKE '${p}%'`).join(' OR ')})`;
export const RATE_LIMIT_SQL = `(coalesce(t.reason, '') ~* '(SOURCE_RATE_LIMITED|RATE_?LIMIT|(^|[^0-9])429([^0-9]|$)|too many requests)')`;

// Same normalisation as the endpoint's SQL (pattern column), so a group key from the list filters exactly that group.
export const PATTERN_SQL = `left(regexp_replace(regexp_replace(coalesce(t.reason, '(sem motivo)'), 'https?://\\S+', '<url>', 'g'), '\\d+', 'N', 'g'), 90)`;

export type ErrorKind = 'transitorio' | 'permanente' | 'limite';

export function isRateLimited(reason: string | null | undefined) {
  return /(SOURCE_RATE_LIMITED|RATE_?LIMIT|(^|[^0-9])429([^0-9]|$)|too many requests)/i.test(String(reason || ''));
}

export function unsafeReason(reason: string | null | undefined) {
  const r = String(reason || '');
  return UNSAFE_REASON_PREFIXES.find((p) => r.startsWith(p)) || null;
}

export function errorKind(task: { state: string; reason?: string | null }): ErrorKind {
  if (isRateLimited(task.reason)) return 'limite';
  return task.state === 'BLOCKED' ? 'permanente' : 'transitorio';
}

// Why a task cannot be retried now, or null when it can. sourceWaitingUntil: the source's cooldown deadline, if any.
export function retryBlocker(
  task: { state: string; reason?: string | null; next_run_at?: string | null },
  sourceWaitingUntil: string | null,
  nowMs = Date.now()
): string | null {
  if (task.state !== 'RETRY_WAIT' && task.state !== 'BLOCKED') return 'Esta tarefa não está em erro (já concluída, em execução ou na fila).';
  const unsafe = unsafeReason(task.reason);
  if (unsafe) return `${unsafe}: o Importer nunca repete este erro sozinho; reenviar pode duplicar páginas ou colidir com capítulo publicado. Exige correção manual.`;
  if (isRateLimited(task.reason)) return 'A fonte pediu para esperar (limite de requisições): tentar antes do prazo só gera outro 429.';
  if (sourceWaitingUntil && Date.parse(sourceWaitingUntil) > nowMs) return 'A fonte está em espera; use "Tentar esta fonte agora" na aba Fontes.';
  if (task.state === 'RETRY_WAIT' && task.next_run_at && Date.parse(task.next_run_at) <= nowMs) return 'A nova tentativa já está liberada; o Importer a executa no próximo ciclo.';
  return null;
}
