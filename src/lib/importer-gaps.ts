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
export function gapState(
  state: string | null,
  reason?: string | null,
): { key: 'reconciliando' | 'irresolvivel' | 'detectada'; detailKey: 'reconciliando' | 'auto_recuperando' | 'aguardando_fonte' | 'impedimento_externo' | 'acao_humana' | 'detectada'; label: string } {
  if (state === 'READY' || state === 'RUNNING') {
    return { key: 'reconciliando', detailKey: 'reconciliando', label: 'Em importação / fila do Importer' };
  }
  if (state === 'RETRY_WAIT') {
    return { key: 'reconciliando', detailKey: 'auto_recuperando', label: 'Em recuperação automática (aguardando nova tentativa)' };
  }
  if (state === 'BLOCKED') {
    const r = String(reason || '');
    if (/Conflict or low confidence|CHAPTER_NUMBER_COLLISION|CHAPTER_DISPLAY_NUMBER|CHAPTER_OWNED_BY_OTHER_ORIGIN/i.test(r)) {
      return { key: 'irresolvivel', detailKey: 'acao_humana', label: 'Exige ação humana (conflito/revisão)' };
    }
    if (/CLIENT_SIDE_ANTI_SCRAPE_BLOCKED|WORK_PROSE_NOVEL|CHAPTER_CONTENT_INVALID_PLACEHOLDER|LICENSED/i.test(r)) {
      return { key: 'irresolvivel', detailKey: 'impedimento_externo', label: 'Impedimento externo na fonte' };
    }
    if (/ALL_ROUTES_UNHEALTHY|SOURCE_NOT_READY|429|RATE_?LIMIT|COOLDOWN/i.test(r)) {
      return { key: 'irresolvivel', detailKey: 'aguardando_fonte', label: 'Aguardando fonte / alternativa compatível' };
    }
    return { key: 'irresolvivel', detailKey: 'auto_recuperando', label: 'Elegível para recuperação automática / multi-fonte' };
  }
  return {
    key: 'detectada',
    detailKey: 'detectada',
    label: state === 'DONE' ? 'Detectada (tarefa concluída, mas o leitor não tem o capítulo)' : 'Detectada (sem tarefa no Importer)',
  };
}

// M19 B-098: format of an image from its first bytes (what /media/{id} actually serves), null if it is not one
export function imageHeadKind(b: Uint8Array): 'jpeg' | 'png' | 'gif' | 'webp' | 'avif' | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x)) return 'png';
  if (ascii(0, 4) === 'GIF8') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(8, 12))) return 'avif';
  return null;
}
