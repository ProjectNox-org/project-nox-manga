// M08-ZIP: one ZIP with many chapters in folders. Pure logic (no I/O) so the plan is testable and the
// modal only renders it: folder name → chapter identity, then compare with the work's chapters.

export interface FolderIdentity {
  /** Normalized number as text ("1", "10.5", "12.2"); null when the folder has no recognizable number. */
  display: string | null;
  special: boolean;
}

export interface ExistingChapter {
  id: string;
  number?: number | string | null;
  display_number?: string | null;
  chapter_kind?: string | null;
  published_at?: string | null;
}

export type PlanStatus = 'novo' | 'existente' | 'conflito';

export interface PlanItem<F = unknown> {
  folder: string;
  display: string | null;
  special: boolean;
  files: F[];
  status: PlanStatus;
  reason?: string;
  existingId?: string;
}

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const SPECIAL_RE = /^(extra|especial|special|omake|bonus|oneshot|one-shot)\b/;
const NUM = String.raw`0*(\d+)(?:[.,](\d+))?`;
// An optional title after a dash/colon is allowed: "Capítulo 01 - O início".
const TAIL = String.raw`\s*(?:[-–—:]\s*.*)?$`;
const CHAPTER_RE = new RegExp(String.raw`^(?:capitulo|cap|chapter|ch|c|#)?[\s._-]*${NUM}${TAIL}`);
const SPECIAL_NUM_RE = new RegExp(String.raw`^[^\d\-–—:]+?[\s._-]*${NUM}${TAIL}`);

const toDisplay = (whole: string, frac?: string) => (frac ? `${whole}.${frac}` : whole);

export function parseChapterFolder(name: string): FolderIdentity {
  const f = fold(name);
  if (SPECIAL_RE.test(f)) {
    const m = f.match(SPECIAL_NUM_RE);
    return { display: m ? toDisplay(m[1], m[2]) : null, special: true };
  }
  const m = f.match(CHAPTER_RE);
  return { display: m ? toDisplay(m[1], m[2]) : null, special: false };
}

/** Same normalization for what the database holds ("010" → "10", "10,5" → "10.5"). */
export function normalizeDisplay(value: unknown): string | null {
  const m = String(value ?? '').trim().match(new RegExp(String.raw`^${NUM}$`));
  return m ? toDisplay(m[1], m[2]) : null;
}

/** Natural order for page names: 1, 2, 10, 11. */
export const naturalCompare = (a: string, b: string) => a.localeCompare(b, 'pt-BR', { numeric: true, sensitivity: 'base' });

/**
 * groups: folder → files (only folders that held images); emptyFolders: folders seen without images;
 * rootFiles: images outside any folder when chapter folders exist.
 */
export function planBatch<F>(
  groups: { folder: string; files: F[] }[],
  existing: ExistingChapter[],
  opts: { emptyFolders?: string[]; rootFiles?: number } = {}
): PlanItem<F>[] {
  const items: PlanItem<F>[] = groups.map((g) => ({ ...g, ...parseChapterFolder(g.folder), status: 'novo' as PlanStatus }));
  const keyOf = (special: boolean, display: string) => `${special ? 's' : 'c'}|${display}`;
  const count = new Map<string, number>();
  for (const it of items) if (it.display) count.set(keyOf(it.special, it.display), (count.get(keyOf(it.special, it.display)) ?? 0) + 1);
  const db = new Map<string, ExistingChapter>();
  for (const c of existing) {
    const d = normalizeDisplay(c.display_number ?? c.number);
    if (d) db.set(keyOf(c.chapter_kind === 'special', d), c);
  }
  for (const it of items) {
    if (!it.display) {
      it.status = 'conflito';
      it.reason = it.special ? 'Especial sem número: defina o número antes de publicar.' : 'Pasta sem número de capítulo reconhecível.';
      continue;
    }
    const key = keyOf(it.special, it.display);
    if ((count.get(key) ?? 0) > 1) {
      it.status = 'conflito';
      it.reason = `Mais de uma pasta para o ${it.special ? 'especial' : 'capítulo'} ${it.display}.`;
      continue;
    }
    const hit = db.get(key);
    if (!hit) continue;
    it.existingId = hit.id;
    if (hit.published_at) it.status = 'existente';
    else {
      it.status = 'conflito';
      it.reason = `O capítulo ${it.display} já existe como rascunho não publicado; conclua-o pelo editor do capítulo.`;
    }
  }
  for (const folder of opts.emptyFolders ?? []) {
    items.push({ folder, ...parseChapterFolder(folder), files: [], status: 'conflito', reason: 'Pasta sem imagens.' });
  }
  if (opts.rootFiles) {
    items.push({ folder: '(raiz do ZIP)', display: null, special: false, files: [], status: 'conflito', reason: `${opts.rootFiles} imagem(ns) solta(s) na raiz junto com pastas de capítulo: mova-as para a pasta certa.` });
  }
  return items.sort((a, b) => Number(a.special) - Number(b.special) || Number(!a.display) - Number(!b.display) || naturalCompare(a.display ?? a.folder, b.display ?? b.folder));
}
