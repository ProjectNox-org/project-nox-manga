export interface NginxLocationBlock {
  modifier: '' | '=' | '^~' | '~' | '~*';
  pattern: string;
  proxyPass: string | null;
  body: string;
}

/**
 * Parse Nginx `location` blocks and their `proxy_pass` / directives using balanced brace matching.
 */
export function parseNginxServerLocations(confText: string): NginxLocationBlock[] {
  const results: NginxLocationBlock[] = [];
  const headerRe = /location\s+(?:(=|\^~|~\*|~)\s+)?(?:"([^"]+)"|'([^']+)'|([^\s{]+))\s*\{/g;
  let match: RegExpExecArray | null;

  while ((match = headerRe.exec(confText)) !== null) {
    const modifier = (match[1] || '') as NginxLocationBlock['modifier'];
    const pattern = match[2] || match[3] || match[4] || '';
    let depth = 1;
    let idx = headerRe.lastIndex;
    while (idx < confText.length && depth > 0) {
      const ch = confText[idx];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      idx += 1;
    }
    const body = confText.slice(headerRe.lastIndex, Math.max(headerRe.lastIndex, idx - 1));
    const proxyMatch = body.match(/proxy_pass\s+([^;\s]+)\s*;/);
    results.push({
      modifier,
      pattern,
      proxyPass: proxyMatch ? proxyMatch[1] : null,
      body
    });
    headerRe.lastIndex = idx;
  }

  return results;
}

/**
 * Resolve which Nginx `location` block matches `pathname` using official Nginx precedence:
 * 1. Exact (`=`) match
 * 2. Longest prefix match (`''` or `^~`); if `^~`, stop immediately
 * 3. First matching regex (`~` case-sensitive, `~*` case-insensitive) in declaration order
 * 4. Longest prefix fallback
 */
export function resolveNginxLocationForPath(
  locations: NginxLocationBlock[],
  pathname: string
): NginxLocationBlock | null {
  for (const loc of locations) {
    if (loc.modifier === '=' && pathname === loc.pattern) {
      return loc;
    }
  }

  let longestPrefix: NginxLocationBlock | null = null;
  for (const loc of locations) {
    if ((loc.modifier === '' || loc.modifier === '^~') && pathname.startsWith(loc.pattern)) {
      if (!longestPrefix || loc.pattern.length > longestPrefix.pattern.length) {
        longestPrefix = loc;
      }
    }
  }

  if (longestPrefix?.modifier === '^~') {
    return longestPrefix;
  }

  for (const loc of locations) {
    if (loc.modifier === '~' || loc.modifier === '~*') {
      const flags = loc.modifier === '~*' ? 'i' : '';
      const re = new RegExp(loc.pattern, flags);
      if (re.test(pathname)) {
        return loc;
      }
    }
  }

  return longestPrefix;
}

export interface RoutingValidationResult {
  ok: boolean;
  errors: string[];
  resolved: Record<string, string | null>;
}

const EXPECTED_ROUTE_UPSTREAMS: Array<{ path: string; upstream: string }> = [
  { path: '/api/works', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/works/11111111-1111-4111-8111-111111111111/rating', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/action', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/chapter-reactions', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/chapters/11111111-1111-4111-8111-111111111111/view', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/hero', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/trending', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/releases', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/shop/purchase', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/shop/equip', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/upload', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/upload/discard', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/invite', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/v1/works', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/v1/chapters', upstream: 'http://127.0.0.1:4322' },
  { path: '/lancamentos', upstream: 'http://127.0.0.1:4322' },
  { path: '/ler/null', upstream: 'http://127.0.0.1:4322' },
  { path: '/api/obras', upstream: 'http://127.0.0.1:3000' },
  { path: '/api/obras/solo-leveling', upstream: 'http://127.0.0.1:3000' },
  { path: '/api/auth/me', upstream: 'http://127.0.0.1:3000' },
  { path: '/media/11111111-1111-4111-8111-111111111111', upstream: 'http://127.0.0.1:3000' },
  { path: '/midia/11111111-1111-4111-8111-111111111111', upstream: 'http://127.0.0.1:3000' }
];

/**
 * Validate `nox-origem` Nginx configuration to ensure `/api/works` and all SvelteKit-owned
 * endpoints route to `127.0.0.1:4322` with rate limiting, without hijacking `nox-api` routes.
 */
export function validateNoxOriginRouting(confText: string): RoutingValidationResult {
  const locations = parseNginxServerLocations(confText);
  const errors: string[] = [];
  const resolved: Record<string, string | null> = {};

  for (const testCase of EXPECTED_ROUTE_UPSTREAMS) {
    const matched = resolveNginxLocationForPath(locations, testCase.path);
    const actualUpstream = matched?.proxyPass ?? null;
    resolved[testCase.path] = actualUpstream;
    if (actualUpstream !== testCase.upstream) {
      errors.push(
        `Route ${testCase.path} resolved to ${actualUpstream ?? '<none>'} (matched ${matched?.modifier || 'prefix'} ${matched?.pattern || '<none>'}), expected ${testCase.upstream}`
      );
    }
  }

  const worksLoc = locations.find((loc) => loc.modifier === '=' && loc.pattern === '/api/works');
  if (!worksLoc) {
    errors.push('Missing exact `location = /api/works` block');
  } else {
    if (!/limit_req\s+zone=nox_api/.test(worksLoc.body)) {
      errors.push('`location = /api/works` missing `limit_req zone=nox_api`');
    }
    if (!/limit_conn\s+nox_conn/.test(worksLoc.body)) {
      errors.push('`location = /api/works` missing `limit_conn nox_conn`');
    }
    if (!/proxy_set_header\s+Host\s+\$host\s*;/.test(worksLoc.body)) {
      errors.push('`location = /api/works` missing `proxy_set_header Host $host;`');
    }
  }

  return { ok: errors.length === 0, errors, resolved };
}
