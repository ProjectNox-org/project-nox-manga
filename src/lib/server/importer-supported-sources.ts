import { executePostgresSql } from '$lib/server/postgres';

// Every source the Importer knows (importer_sources), with its public domain and one real work link (or the work id the
// link must contain) taken from importer_work_mappings, so staff see what can be prioritized by link.
const SQL = `
SELECT s.id, s.name, s.base_url, s.enabled, s.status, h.health, h.cooldown_until, m.source_work_id, m.source_slug
FROM public.importer_sources s
LEFT JOIN public.importer_lite_source_health h ON h.source = s.id
LEFT JOIN LATERAL (
  SELECT source_work_id, source_slug FROM public.importer_work_mappings
  WHERE source = s.id ORDER BY updated_at DESC LIMIT 1
) m ON true
ORDER BY s.name`;

export type SupportedSource = {
  id: string; name: string; host: string; baseUrl: string; enabled: boolean;
  availability: 'disponivel' | 'instavel' | 'em-pausa' | 'desativada'; example: string | null;
};

export const hostOf = (u: string) => {
  try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
};

export function toSupportedSource(r: any): SupportedSource {
  const baseUrl = String(r.base_url || '').replace(/\/+$/, '');
  const wid = String(r.source_work_id || '').split('|')[0];
  const key = r.source_slug || wid;
  const example = wid.startsWith('http') ? wid : key && baseUrl ? `${baseUrl}/…/${key}` : null;
  const availability = !r.enabled || r.status !== 'ACTIVE' ? 'desativada'
    : r.cooldown_until && new Date(r.cooldown_until) > new Date() ? 'em-pausa'
    : r.health && r.health !== 'HEALTHY' ? 'instavel' : 'disponivel';
  return { id: r.id, name: r.name, host: hostOf(baseUrl), baseUrl, enabled: Boolean(r.enabled), availability, example };
}

export async function loadSupportedSources(env: any): Promise<SupportedSource[]> {
  const { rows } = await executePostgresSql(SQL, [], env);
  return rows.map(toSupportedSource).filter((s: SupportedSource) => s.host);
}
