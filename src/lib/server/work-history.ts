// B-062: edit history of a work, from the audit_log entry every editor save already writes (full snapshot of the
// submitted form). Changed fields come from comparing each snapshot with the one before it.
const FIELDS: Record<string, string> = {
  title: 'Título',
  slug: 'Slug',
  aliases: 'Títulos alternativos',
  synopsis: 'Sinopse',
  description: 'Descrição',
  author: 'Autor',
  artist: 'Ilustrador',
  kind: 'Formato',
  status: 'Situação',
  year: 'Ano',
  age_rating: 'Faixa etária',
  content_rating: 'Classificação',
  cover_id: 'Capa',
  tags: 'Tags'
};

export type HistoryEntry = { at: string; actor: string; fields: string[] };

const norm = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...v].map(String).sort() : v == null ? '' : String(v));

// rows: newest first, one more than shown so the oldest shown entry can be compared too.
export function buildWorkHistory(rows: { created_at: string; actor: string | null; metadata: any }[], limit = 10): HistoryEntry[] {
  return rows.slice(0, limit).map((row, i) => {
    const before = rows[i + 1]?.metadata;
    const after = row.metadata || {};
    const fields = before
      ? Object.keys(FIELDS).filter((f) => norm(after[f]) !== norm(before[f])).map((f) => FIELDS[f])
      : ['Primeiro registro no histórico'];
    return { at: row.created_at, actor: row.actor || 'Conta removida', fields };
  });
}
