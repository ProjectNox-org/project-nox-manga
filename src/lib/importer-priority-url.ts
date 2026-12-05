// M16: what a pasted link in "Priorizar obra" means. Pure parsing, no network: the panel never fetches the link, it only
// matches it against the Importer's catalog (importer_work_mappings), so an internal address cannot be reached (no SSRF).

// Public hosts of the Importer adapters (project-nox-importer src/sources/*). Kuro is recognised only to say it is off.
export const PROVIDER_HOSTS: Record<string, string> = {
  'nexusmangas.com': 'nexus',
  'mangaflix.net': 'mangaflix',
  'manhastro.net': 'manhastro',
  'mangotoons.com': 'mangotoons',
  'kuromangas.com': 'kuro',
};
export const SITE_HOSTS = ['projectnox.org'];

const CHAPTER_SEGMENT = /^(cap|capitulo|capitulos|chapter|chapters|ch|leitor|ler|read|episodio)([-_.]?\d.*)?$/i;

export type ParsedLink =
  | { kind: 'error'; error: string }
  | { kind: 'site'; slug: string }
  | { kind: 'source'; provider: string; segments: string[]; chapter: boolean; upgraded: boolean; cleanUrl: string };

export function looksLikeUrl(q: string) {
  // "Re:Zero" is a title: a scheme only counts with // or when it is one of the unsafe ones
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(q) || /^(javascript|data|file|blob|mailto):/i.test(q) ||
    /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/|$)/i.test(q) || /^localhost(:\d+)?(\/|$)/i.test(q);
}

export function parsePriorityLink(raw: string, ownHost = '', hosts: Record<string, string> = PROVIDER_HOSTS): ParsedLink {
  const q = raw.trim();
  const scheme = q.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
  // "host:port/..." also parses as a scheme; only a real one followed by // or a known unsafe scheme counts
  if (scheme && !['http', 'https'].includes(scheme) && (/^[a-z][a-z0-9+.-]*:\/\//i.test(q) || ['javascript', 'data', 'file', 'ftp', 'blob', 'mailto'].includes(scheme))) {
    return { kind: 'error', error: 'Só links http ou https de uma fonte suportada são aceitos.' };
  }
  let u: URL;
  try {
    u = new URL(scheme === 'http' || scheme === 'https' ? q : `https://${q}`);
  } catch {
    return { kind: 'error', error: 'Link inválido. Cole o endereço completo da página da obra.' };
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
    /^\d+(\.\d+){3}$/.test(host) || host.startsWith('[') || /^\d+$/.test(host)
  ) {
    return { kind: 'error', error: 'Endereço interno ou IP não é aceito. Use o link público da obra na fonte.' };
  }
  const segments = u.pathname.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
  if (SITE_HOSTS.includes(host) || (ownHost && host === ownHost.toLowerCase().replace(/^www\./, ''))) {
    const i = segments.indexOf('obra');
    if (i < 0 || !segments[i + 1]) return { kind: 'error', error: 'Link do Project Nox sem obra. Use o endereço /obra/<nome-da-obra>.' };
    return { kind: 'site', slug: segments[i + 1] };
  }
  const provider = hosts[host];
  if (!provider) {
    return { kind: 'error', error: `Domínio não suportado (${host}): o Importer não lê esta fonte, então um link dela não pode ser priorizado. Veja a lista de fontes suportadas abaixo ou busque a obra pelo título.` };
  }
  if (segments.length === 0) return { kind: 'error', error: 'Link sem obra: cole o endereço da página da obra, não a página inicial da fonte.' };
  const cut = segments.findIndex((s) => CHAPTER_SEGMENT.test(s));
  const workSegments = cut > 0 ? segments.slice(0, cut) : segments;
  return {
    kind: 'source',
    provider,
    // most specific first: the work id/slug is usually the last segment before any chapter part
    segments: [...workSegments].reverse(),
    chapter: cut > 0,
    upgraded: u.protocol === 'http:',
    // query string and fragment dropped: tracking parameters never identify the work
    cleanUrl: `https://${u.hostname}${u.pathname}`,
  };
}
