const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const RESERVED_SCAN_SLUGS = new Set([
  'api',
  'admin',
  'auth',
  'cadastrar',
  'config',
  'configuracoes',
  'criar',
  'editar',
  'entrar',
  'index',
  'login',
  'logout',
  'me',
  'media',
  'new',
  'nova',
  'novo',
  'null',
  'painel',
  'privacidade',
  'scan',
  'scans',
  'settings',
  'sobre',
  'staff',
  'undefined'
]);

/**
 * Normalizes a scan name or slug into a URL-safe lowercase ASCII slug.
 */
export function normalizeScanSlug(value: string): string {
  const cleaned = String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');

  if (!cleaned) return 'scan';
  if (RESERVED_SCAN_SLUGS.has(cleaned)) return `${cleaned}-scan`;
  return cleaned;
}

export function isUuidString(value: string | null | undefined): boolean {
  return Boolean(value && UUID_RE.test(value.trim()));
}

export type ScanUrlTarget =
  | string
  | { id?: string | null; slug?: string | null }
  | null
  | undefined;

/**
 * Builds the canonical friendly Scan workspace URL (`/scan/<slug>`),
 * falling back to `/scan?id=<uuid>` only when no slug is available.
 */
export function buildScanWorkspaceUrl(
  target: ScanUrlTarget,
  extraParams?: Record<string, string | number | boolean | null | undefined>,
  hash?: string
): string {
  const search = new URLSearchParams();
  if (extraParams) {
    for (const [key, val] of Object.entries(extraParams)) {
      if (val !== undefined && val !== null && val !== '') {
        search.set(key, String(val));
      }
    }
  }

  let basePath = '/scan';
  if (typeof target === 'string') {
    const trimmed = target.trim();
    if (trimmed) {
      if (isUuidString(trimmed)) {
        search.set('id', trimmed);
      } else {
        basePath = `/scan/${encodeURIComponent(trimmed)}`;
      }
    }
  } else if (target && typeof target === 'object') {
    const slug = typeof target.slug === 'string' ? target.slug.trim() : '';
    const id = typeof target.id === 'string' ? target.id.trim() : '';
    if (slug) {
      basePath = `/scan/${encodeURIComponent(slug)}`;
    } else if (id) {
      search.set('id', id);
    }
  }

  const qs = search.toString();
  const normalizedHash = hash ? (hash.startsWith('#') ? hash : `#${hash}`) : '';
  return `${basePath}${qs ? `?${qs}` : ''}${normalizedHash}`;
}
