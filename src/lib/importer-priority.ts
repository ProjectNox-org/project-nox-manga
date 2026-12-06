export interface PriorityProgressStats {
  totalDiscovered: number;
  completed: number;
  catalogPublished: number;
  publishedSinceRequest: number;
  pending: number;
  running: number;
  retryWait: number;
  blocked: number;
  staged: number;
  published: number;
  percent: number;
  currentChapter: string | number | null;
}

/**
 * Computes honest Staff priority progress separating existing catalog coverage
 * from chapters processed since the request, never reporting 100% while tasks
 * remain pending or blocked.
 */
export function computePriorityProgress(input: {
  catalogPublished: number;
  publishedSinceRequest: number;
  pending: number;
  running?: number;
  retryWait?: number;
  blocked: number;
  currentChapter?: string | number | null;
}): PriorityProgressStats {
  const catalogPublished = Math.max(0, Number(input.catalogPublished || 0));
  const publishedSinceRequest = Math.max(0, Number(input.publishedSinceRequest || 0));
  const pending = Math.max(0, Number(input.pending || 0));
  const running = Math.max(0, Number(input.running || 0));
  const retryWait = Math.max(0, Number(input.retryWait || 0));
  const blocked = Math.max(0, Number(input.blocked || 0));

  const requestWorkTotal = publishedSinceRequest + pending + blocked;
  const hasOpenWork = pending > 0 || blocked > 0;
  const percent = hasOpenWork
    ? requestWorkTotal > 0
      ? Math.min(99, Math.round((publishedSinceRequest / requestWorkTotal) * 100))
      : 0
    : requestWorkTotal > 0 || catalogPublished > 0
      ? 100
      : 0;

  return {
    totalDiscovered: requestWorkTotal > 0 ? requestWorkTotal : catalogPublished,
    completed: requestWorkTotal > 0 ? publishedSinceRequest : catalogPublished,
    catalogPublished,
    publishedSinceRequest,
    pending,
    running,
    retryWait,
    blocked,
    staged: 0,
    published: catalogPublished,
    percent,
    currentChapter: input.currentChapter ?? null,
  };
}

export function formatDynamicQueuePosition(queuePos: {
  inReadyQueue?: boolean;
  aheadTotal?: number;
  aheadP0?: number;
  running?: number;
  blocked?: number;
  pending?: number;
  retryWait?: number;
  nextRunAt?: string | null;
} | null | undefined): { badge: string; detail: string; tone: 'active' | 'queued' | 'waiting' | 'blocked' | 'done' } {
  if (!queuePos) {
    return { badge: 'Sincronizando', detail: 'Verificando posição atual na fila.', tone: 'queued' };
  }
  const pending = Number(queuePos.pending || 0);
  const running = Number(queuePos.running || 0);
  const blocked = Number(queuePos.blocked || 0);
  const retryWait = Number(queuePos.retryWait || 0);
  const aheadTotal = Number(queuePos.aheadTotal || 0);
  const aheadP0 = Number(queuePos.aheadP0 || 0);

  if (running > 0) {
    return {
      badge: 'Em execução agora',
      detail: aheadP0 > 0
        ? `Trabalhador ativo na obra agora (${aheadP0} lançamento(s) P0 seguem em paralelo).`
        : 'Um trabalhador do Importer está baixando/enviando capítulos desta obra neste momento.',
      tone: 'active',
    };
  }
  if (pending === 0 && blocked > 0) {
    return {
      badge: 'Bloqueada por falhas',
      detail: `Não há capítulos prontos na fila agora — ${blocked} tarefa(s) precisam de revisão ou nova tentativa.`,
      tone: 'blocked',
    };
  }
  if (pending === 0) {
    return {
      badge: 'Sem pendências',
      detail: 'Todos os capítulos conhecidos desta solicitação já avançaram na fila.',
      tone: 'done',
    };
  }
  if (queuePos.inReadyQueue) {
    if (aheadTotal === 0) {
      return {
        badge: 'Próxima da fila (#1)',
        detail: 'Assume o próximo slot livre do Importer imediatamente.',
        tone: 'queued',
      };
    }
    const pos = aheadTotal + 1;
    const detail = aheadP0 > 0
      ? `${aheadTotal} obra(s) à frente na ordem do agendador (${aheadP0} lançamento(s) P0 têm prioridade máxima).`
      : `${aheadTotal} obra(s) à frente na ordem do agendador.`;
    return { badge: `Posição #${pos} na fila`, detail, tone: 'queued' };
  }
  if (retryWait > 0 && queuePos.nextRunAt) {
    const targetMs = Date.parse(queuePos.nextRunAt);
    const minLeft = Number.isFinite(targetMs) ? Math.max(1, Math.ceil((targetMs - Date.now()) / 60_000)) : null;
    return {
      badge: minLeft ? `Em pausa (~${minLeft} min)` : 'Em pausa automática',
      detail: 'Aguardando o prazo de respiro da fonte para tentar novamente automaticamente.',
      tone: 'waiting',
    };
  }
  return {
    badge: 'Na fila de espera',
    detail: 'Aguardando janela do agendador para assumir o próximo turno.',
    tone: 'waiting',
  };
}
