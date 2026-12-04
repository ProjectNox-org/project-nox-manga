// M18 Próximas Obras / Próximos Capítulos: filters and keyset cursors shared by the endpoint and the panel.
export const UPCOMING_PAGE = 50;

// importer_lite_tasks.priority / importer_lite_ready_works.priority rank (project-nox-importer src/lite/types.ts
// LITE_PRIORITY_RANK; repository.ts priorityName): lower runs first.
export const PRIORITY_NAMES = ['P0', 'STAFF', 'P1', 'P2'] as const;
export const PRIORITY_LABELS: Record<string, string> = {
  P0: 'P0 · lançamento novo',
  STAFF: 'Staff · pedido da equipe',
  P1: 'P1 · completar obra',
  P2: 'P2 · manutenção',
};
export const priorityName = (rank: number) => PRIORITY_NAMES[rank] ?? 'P2';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isTs = (v: unknown) => typeof v === 'string' && (v === '-infinity' || !Number.isNaN(Date.parse(v)));
const isRank = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 9;

export const encodeCursor = (values: unknown[]) => Buffer.from(JSON.stringify(values)).toString('base64url');

function decodeCursor(raw: string): unknown[] | null {
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// Cursor shapes: obras [priority, operation_rank, last_claimed_at|-infinity, next_run_at, work_key];
// capitulos/prioridade [priority, next_run_at, id]; capitulos/criado [created_at, id]; capitulos/vencimento [next_run_at, id].
const CURSOR_OK: Record<string, (c: unknown[]) => boolean> = {
  obras: (c) => c.length === 5 && isRank(c[0]) && isRank(c[1]) && isTs(c[2]) && isTs(c[3]) && typeof c[4] === 'string' && (c[4] as string).length <= 200,
  prioridade: (c) => c.length === 3 && isRank(c[0]) && isTs(c[1]) && UUID.test(String(c[2])),
  criado: (c) => c.length === 2 && isTs(c[0]) && UUID.test(String(c[1])),
  vencimento: (c) => c.length === 2 && isTs(c[0]) && UUID.test(String(c[1])),
};

export function upcomingParams(q: URLSearchParams) {
  const vista = q.get('vista') === 'capitulos' ? 'capitulos' : 'obras';
  const pr = (q.get('prioridade') || '').toUpperCase();
  if (pr && !(PRIORITY_NAMES as readonly string[]).includes(pr)) return { error: 'Prioridade inválida. Use P0, STAFF, P1 ou P2.' };
  const ordem = vista === 'obras' ? 'obras' : q.get('ordem') || 'prioridade';
  if (!CURSOR_OK[ordem] || ordem === 'obras' && vista !== 'obras') return { error: 'Ordem inválida. Use prioridade, criado ou vencimento.' };
  const obra = (q.get('obra') || '').trim().slice(0, 120) || null;
  // Chapter: a number (12, 12,5) compares numerically; anything else ("Extra", "Especial 2") matches the label exactly.
  const capRaw = (q.get('capitulo') || '').trim().slice(0, 40);
  const capNum = /^\d{1,9}([.,]\d{1,6})?$/.test(capRaw) ? capRaw.replace(',', '.') : null;
  let cursor: unknown[] | null = null;
  const rawCursor = q.get('depois');
  if (rawCursor) {
    cursor = decodeCursor(rawCursor);
    if (!cursor || !CURSOR_OK[ordem](cursor)) return { error: 'Posição de paginação inválida. Volte à primeira página.' };
  }
  return {
    vista,
    ordem,
    prioridade: pr ? PRIORITY_NAMES.indexOf(pr as any) : null,
    obra,
    obraLike: obra ? `%${obra.replace(/[\\%_]/g, (c) => '\\' + c)}%` : null,
    capNum,
    capText: capRaw && !capNum ? capRaw : null,
    cursor,
  };
}
