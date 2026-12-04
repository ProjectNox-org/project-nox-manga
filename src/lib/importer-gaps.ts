// M19 Capítulos faltando: filters over the per-work gap summary (see $lib/server/importer-gaps-sql).
export const GAP_FILTERS = ['todas', 'lacunas', 'saudaveis', 'reconciliando', 'irresolviveis'] as const;
export type GapFilter = (typeof GAP_FILTERS)[number];

export type GapWork = {
  work_id: string;
  title: string;
  slug: string;
  gaps: number;
  reconciling: number;
  blocked: number;
  specials: number;
  first_missing: string[];
};

const plain = (v: string) => v.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const KEEP: Record<GapFilter, (w: GapWork) => boolean> = {
  todas: () => true,
  lacunas: (w) => w.gaps > 0,
  saudaveis: (w) => w.gaps === 0,
  reconciliando: (w) => w.reconciling > 0,
  irresolviveis: (w) => w.blocked > 0,
};

// works needing action first (blocked, then waiting without a task, then most gaps), then by title
export function filterGapWorks(works: GapWork[], filter: GapFilter, q = ''): GapWork[] {
  const needle = plain(q.trim());
  return works
    .filter((w) => KEEP[filter](w) && (!needle || plain(w.title).includes(needle) || w.slug.includes(needle)))
    .sort((a, b) => b.blocked - a.blocked || (b.gaps - b.reconciling) - (a.gaps - a.reconciling) || b.gaps - a.gaps || a.title.localeCompare(b.title, 'pt-BR'));
}

// state of one missing chapter, from the Importer task that would fill it
export function gapState(state: string | null): { key: 'reconciliando' | 'irresolvivel' | 'detectada'; label: string } {
  if (state === 'READY' || state === 'RUNNING' || state === 'RETRY_WAIT') return { key: 'reconciliando', label: 'Reconciliando (na fila do Importer)' };
  if (state === 'BLOCKED') return { key: 'irresolvivel', label: 'Irresolvível agora (tarefa bloqueada)' };
  return { key: 'detectada', label: state === 'DONE' ? 'Detectada (tarefa concluída, mas o leitor não tem o capítulo)' : 'Detectada (sem tarefa no Importer)' };
}
