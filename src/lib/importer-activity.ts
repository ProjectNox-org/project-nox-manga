// M13 Atividade do Importer: filters shared by the endpoint (validation) and the panel (labels).
export const ACTIVITY_PAGE = 50;
export const ACTIVITY_EXPORT_MAX = 1000;

export const ACTIVITY_WINDOWS = {
  '5m': { interval: '5 minutes', label: 'Últimos 5 minutos' },
  '1h': { interval: '1 hour', label: 'Última hora' },
  '24h': { interval: '24 hours', label: 'Últimas 24 horas' },
  '7d': { interval: '7 days', label: 'Últimos 7 dias' },
} as const;
export type ActivityWindow = keyof typeof ACTIVITY_WINDOWS;

export const ACTIVITY_STATUS = {
  sucesso: 'Publicado',
  pendente: 'Baixado, publicação pendente',
  executando: 'Em execução',
  retry: 'Aguardando nova tentativa',
  erro: 'Bloqueado (erro)',
  fila: 'Na fila',
} as const;
export type ActivityStatus = keyof typeof ACTIVITY_STATUS;

export const TASK_TYPE_LABELS: Record<string, string> = {
  IMPORT_CHAPTER: 'Importar capítulo',
  PUBLISH: 'Publicar capítulo',
  CATALOG: 'Catálogo da obra',
  DISCOVER: 'Descoberta de obras',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function activityParams(q: URLSearchParams) {
  const janela = (q.get('janela') || '1h') as ActivityWindow;
  if (!ACTIVITY_WINDOWS[janela]) return { error: 'Janela inválida. Use 5m, 1h, 24h ou 7d.' };
  const status = q.get('status') || null;
  if (status && !(status in ACTIVITY_STATUS)) return { error: 'Status inválido.' };
  const obra = (q.get('obra') || '').trim().slice(0, 120) || null;
  const capRaw = (q.get('capitulo') || '').trim().replace(',', '.');
  if (capRaw && !/^\d{1,9}(\.\d{1,6})?$/.test(capRaw)) return { error: 'Capítulo inválido. Use um número, ex.: 12 ou 12,5.' };
  const fonte = (q.get('fonte') || '').trim().slice(0, 80) || null;
  const cursor = q.get('depois') || '';
  let cursorAt: string | null = null;
  let cursorId: string | null = null;
  if (cursor) {
    const [at, id] = cursor.split('|');
    if (!at || Number.isNaN(Date.parse(at)) || !UUID.test(id || '')) return { error: 'Posição de paginação inválida.' };
    cursorAt = at;
    cursorId = id;
  }
  return {
    janela,
    interval: ACTIVITY_WINDOWS[janela].interval,
    obra,
    // ILIKE pattern with the user's own % and _ taken literally
    obraLike: obra ? `%${obra.replace(/[\\%_]/g, (c) => '\\' + c)}%` : null,
    capitulo: capRaw || null,
    fonte,
    status,
    asc: q.get('ordem') === 'asc',
    cursorAt,
    cursorId,
  };
}

const CSV_COLS = ['updated_at', 'status', 'task_type', 'work_title', 'chapter_number', 'source', 'attempts', 'reason', 'id'] as const;
const CSV_HEAD = ['horario', 'status', 'tipo', 'obra', 'capitulo', 'fonte', 'tentativas', 'motivo', 'job_id'];

// Quotes every cell; cells starting with = + - @ get a leading ' so spreadsheets do not run them as formulas.
export function toCsv(rows: any[], cols: readonly string[] = CSV_COLS, head: readonly string[] = CSV_HEAD): string {
  const cell = (v: unknown) => {
    let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };
  return '﻿' + [head.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
