import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('sec hardening: noindex, robots and DMCA page', () => {
  it('robots.txt has no Sitemap line and no global Disallow', () => {
    const robots = read('static/robots.txt');
    expect(robots).not.toMatch(/^Sitemap:/m);
    const wildcard = robots.split(/^User-agent: \*$/m)[1] ?? '';
    expect(wildcard).not.toMatch(/^Disallow: \/$/m);
  });

  it('app.html declares a noindex robots meta tag', () => {
    expect(read('src/app.html')).toContain('<meta name="robots" content="noindex, nofollow, noarchive" />');
  });

  it('footer has exactly the /dmca, /privacidade and /sobre links', () => {
    const layout = read('src/routes/+layout.svelte');
    const footer = layout.slice(layout.indexOf('<footer'), layout.indexOf('</footer>'));
    const hrefs = [...footer.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    const navHrefs = hrefs.filter((h) => ['/dmca', '/privacidade', '/sobre'].includes(h));
    expect(navHrefs).toEqual(['/dmca', '/privacidade', '/sobre']);
    expect(hrefs.filter((h) => h.startsWith('/') && !h.startsWith('//'))).toEqual(
      expect.arrayContaining(['/dmca', '/privacidade', '/sobre'])
    );
    expect(footer).not.toMatch(/href="\/(catalogo|ranking|scans|loja)"/);
  });

  it('dmca page has the mailto contact and the notice title', () => {
    const page = read('src/routes/dmca/+page.svelte');
    expect(page).toContain('mailto:dmcaprojectnox@proton.me');
    expect(page).toContain('Copyright & DMCA Notice');
  });

  it('sitemap route folders are gone', () => {
    for (const dir of ['sitemap.xml', 'sitemap-static.xml', 'sitemap-[date].xml']) {
      expect(existsSync(new URL(`../src/routes/${dir}`, import.meta.url))).toBe(false);
    }
  });

  it('hooks set the strict noindex header', () => {
    expect(read('src/hooks.server.ts')).toContain("'noindex, nofollow, noarchive'");
  });

  it('CSP has no http: in img-src and declares object-src, base-uri and form-action', () => {
    const config = read('svelte.config.js');
    const imgSrc = config.match(/'img-src': \[([^\]]*)\]/)?.[1] ?? '';
    expect(imgSrc).not.toMatch(/'http:'/);
    expect(config).toMatch(/'object-src': \['none'\]/);
    expect(config).toMatch(/'base-uri': \['self'\]/);
    expect(config).toMatch(/'form-action': \['self'\]/);
  });

  it('edge-wide headers are left to nginx (B-003: no duplicates)', () => {
    const hooks = read('src/hooks.server.ts');
    for (const h of ['Strict-Transport-Security', 'X-Frame-Options', 'Permissions-Policy', "'X-Content-Type-Options'"]) {
      expect(hooks).not.toContain(`headers.set(${h.startsWith("'") ? h : `'${h}'`}`);
    }
  });
});
