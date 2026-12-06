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

export interface HumanizedImporterError {
  title: string;
  summary: string;
  suggestion: string;
  technicalCode: string | null;
}

/**
 * Translates raw Importer V3 backend error codes into plain-Portuguese messages
 * understandable by non-technical Staff volunteers, keeping the raw code aside
 * for optional technical inspection.
 */
export function humanizeImporterError(rawReason: string | null | undefined): HumanizedImporterError {
  const raw = String(rawReason || '').trim();
  if (!raw) {
    return {
      title: 'Aguardando nova tentativa',
      summary: 'A tarefa ainda não recebeu um motivo detalhado de falha.',
      suggestion: 'Acompanhe o próximo ciclo ou abra a aba Atividade.',
      technicalCode: null,
    };
  }
  const code = raw.replace(/https?:\/\/\S+/g, '<url>');
  if (/(SOURCE_RATE_LIMITED|RATE_?LIMIT|429|too many requests)/i.test(raw)) {
    return {
      title: 'Limite temporário da fonte (429)',
      summary: 'O site de origem pediu uma pausa porque recebeu muitos pedidos seguidos.',
      suggestion: 'O Importer espera o prazo acabar e retoma sozinho.',
      technicalCode: code,
    };
  }
  if (/(CATALOG_SOURCE_TIMEOUT|CHAPTER_MANIFEST_TIMEOUT|ETIMEDOUT|ECONNRESET|aborted|timeout)/i.test(raw)) {
    return {
      title: 'Fonte demorou para responder',
      summary: 'O site de origem não respondeu dentro do tempo esperado.',
      suggestion: 'O Importer tenta novamente automaticamente ou usa outra fonte ligada.',
      technicalCode: code,
    };
  }
  if (/PAGE_HTTP_403|HTTP_?403|CLOUDFLARE|FORBIDDEN/i.test(raw)) {
    return {
      title: 'Fonte bloqueou acesso às imagens (403)',
      summary: 'O site de origem recusou o acesso automático às páginas deste capítulo.',
      suggestion: 'Se persistir, envie este capítulo manualmente ou tente outra fonte.',
      technicalCode: code,
    };
  }
  if (/PAGE_HTTP_404|HTTP_?404|NOT_FOUND|EMPTY_CHAPTER_IMAGES/i.test(raw)) {
    return {
      title: 'Capítulo ou páginas ausentes na fonte (404)',
      summary: 'A fonte listou o capítulo, mas as imagens não estão disponíveis no endereço esperado.',
      suggestion: 'Confira a fonte original ou envie o capítulo manualmente.',
      technicalCode: code,
    };
  }
  if (/UPLOAD_OUTCOME_UNKNOWN/i.test(raw)) {
    return {
      title: 'Envio interrompido sem confirmação',
      summary: 'A conexão caiu durante o envio anterior das páginas e não deu para confirmar se tudo subiu.',
      suggestion: 'Confira o capítulo no editor da obra antes de tentar de novo ou enviar manualmente.',
      technicalCode: code,
    };
  }
  if (/(CHAPTER_NUMBER_COLLISION|CHAPTER_DISPLAY_NUMBER|ALREADY_PUBLISHED)/i.test(raw)) {
    return {
      title: 'Conflito com capítulo já existente',
      summary: 'Já existe um capítulo com esse mesmo número no catálogo da obra.',
      suggestion: 'Verifique a lista de capítulos da obra no Admin.',
      technicalCode: code,
    };
  }
  if (/MAX_ATTEMPTS_EXHAUSTED/i.test(raw)) {
    return {
      title: 'Limite de tentativas atingido',
      summary: 'O capítulo falhou várias vezes seguidas e foi pausado para não travar a fila.',
      suggestion: 'Use "Tentar novamente" ou envie manualmente se a fonte estiver instável.',
      technicalCode: code,
    };
  }
  if (/ALL_ROUTES_UNHEALTHY/i.test(raw)) {
    return {
      title: 'Nenhuma fonte saudável disponível',
      summary: 'Todas as fontes ligadas a este capítulo estão em pausa ou instáveis agora.',
      suggestion: 'Confira a aba Fontes para ver quando o cooldown termina.',
      technicalCode: code,
    };
  }
  if (/SOURCE_PAGE_MANIFEST_CHANGED_AFTER_PARTIAL_STORAGE|PARTIAL_UPLOAD_SOURCE_ROUTE_UNAVAILABLE/i.test(raw)) {
    return {
      title: 'Lista de páginas mudou durante o envio',
      summary: 'A fonte alterou as páginas enquanto o capítulo estava sendo salvo pela metade.',
      suggestion: 'Revise ou envie este capítulo manualmente para garantir integridade.',
      technicalCode: code,
    };
  }
  return {
    title: 'Falha ao importar capítulo',
    summary: 'Ocorreu uma instabilidade técnica ao buscar ou salvar este capítulo.',
    suggestion: 'Abra os detalhes técnicos se quiser inspecionar o código bruto.',
    technicalCode: code,
  };
}
