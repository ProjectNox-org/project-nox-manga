import fs from 'node:fs';
import path from 'node:path';

const targetPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), '../infra/nginx/nox-origem.conf');

const confText = fs.readFileSync(targetPath, 'utf8');

function parseLocations(text) {
  const results = [];
  const headerRe = /location\s+(?:(=|\^~|~\*|~)\s+)?(?:"([^"]+)"|'([^']+)'|([^\s{]+))\s*\{/g;
  let match;
  while ((match = headerRe.exec(text)) !== null) {
    const modifier = match[1] || '';
    const pattern = match[2] || match[3] || match[4] || '';
    let depth = 1;
    let idx = headerRe.lastIndex;
    while (idx < text.length && depth > 0) {
      if (text[idx] === '{') depth += 1;
      else if (text[idx] === '}') depth -= 1;
      idx += 1;
    }
    const body = text.slice(headerRe.lastIndex, Math.max(headerRe.lastIndex, idx - 1));
    const proxyMatch = body.match(/proxy_pass\s+([^;\s]+)\s*;/);
    results.push({ modifier, pattern, proxyPass: proxyMatch ? proxyMatch[1] : null, body });
    headerRe.lastIndex = idx;
  }
  return results;
}

function resolvePath(locations, pathname) {
  for (const loc of locations) {
    if (loc.modifier === '=' && pathname === loc.pattern) return loc;
  }
  let longest = null;
  for (const loc of locations) {
    if ((loc.modifier === '' || loc.modifier === '^~') && pathname.startsWith(loc.pattern)) {
      if (!longest || loc.pattern.length > longest.pattern.length) longest = loc;
    }
  }
  if (longest?.modifier === '^~') return longest;
  for (const loc of locations) {
    if (loc.modifier === '~' || loc.modifier === '~*') {
      if (new RegExp(loc.pattern, loc.modifier === '~*' ? 'i' : '').test(pathname)) return loc;
    }
  }
  return longest;
}

const locations = parseLocations(confText);
const expected = [
  ['/api/works', 'http://127.0.0.1:4322'],
  ['/api/works/11111111-1111-4111-8111-111111111111/rating', 'http://127.0.0.1:4322'],
  ['/api/action', 'http://127.0.0.1:4322'],
  ['/api/releases', 'http://127.0.0.1:3000'],
  ['/api/obras', 'http://127.0.0.1:3000'],
  ['/media/11111111-1111-4111-8111-111111111111', 'http://127.0.0.1:3000']
];

let failed = false;
for (const [p, want] of expected) {
  const got = resolvePath(locations, p)?.proxyPass ?? null;
  if (got !== want) {
    console.error(`FAIL: ${p} -> ${got} (expected ${want})`);
    failed = true;
  }
}

if (failed) process.exit(1);
console.log(`PASS: Nginx routing verified cleanly for ${targetPath}`);
