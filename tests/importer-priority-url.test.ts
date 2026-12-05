import { describe, expect, it } from 'vitest';
import { looksLikeUrl, parsePriorityLink } from '../src/lib/importer-priority-url';

describe('Priorizar obra: pasted links (M16)', () => {
  it('reads a supported source, ignoring tracking and upgrading http', () => {
    expect(parsePriorityLink('http://www.manhastro.net/manga/o-rei-demonio?utm_source=x#top')).toMatchObject({
      kind: 'source', provider: 'manhastro', segments: ['o-rei-demonio', 'manga'], chapter: false, upgraded: true,
      cleanUrl: 'https://www.manhastro.net/manga/o-rei-demonio',
    });
  });
  it('turns a chapter link into its work', () => {
    expect(parsePriorityLink('https://mangotoons.com/obras/12241/capitulo-7')).toMatchObject({ segments: ['12241', 'obras'], chapter: true });
    expect(parsePriorityLink('mangaflix.net/br/manga/abc/chapter/3')).toMatchObject({ provider: 'mangaflix', chapter: true, segments: ['abc', 'manga', 'br'] });
  });
  it('refuses internal addresses, other schemes and unknown domains', () => {
    for (const bad of ['http://127.0.0.1/admin', 'http://169.254.169.254/latest/meta-data', 'localhost:5173/x', 'http://[::1]/', 'http://2130706433/'])
      expect(parsePriorityLink(bad)).toMatchObject({ kind: 'error', error: expect.stringMatching(/interno/) });
    expect(parsePriorityLink('javascript:alert(1)')).toMatchObject({ kind: 'error', error: expect.stringMatching(/http ou https/) });
    expect(parsePriorityLink('ftp://manhastro.net/x')).toMatchObject({ kind: 'error' });
    expect(parsePriorityLink('https://evil.example/manga/x')).toMatchObject({ kind: 'error', error: expect.stringMatching(/Domínio não suportado \(evil\.example\)/) });
    expect(parsePriorityLink('https://manhastro.net/')).toMatchObject({ kind: 'error', error: expect.stringMatching(/sem obra/) });
  });
  it('resolves the site own work pages', () => {
    expect(parsePriorityLink('https://projectnox.org/obra/solo-leveling?ref=1')).toEqual({ kind: 'site', slug: 'solo-leveling' });
    expect(parsePriorityLink('http://localhost:5182/obra/x', 'localhost:5182')).toMatchObject({ kind: 'error' });
  });
  it('tells links from titles', () => {
    expect(looksLikeUrl('solo leveling')).toBe(false);
    expect(looksLikeUrl('Re:Zero')).toBe(false);
    expect(looksLikeUrl('javascript:alert(1)')).toBe(true);
    expect(looksLikeUrl('localhost:5173/x')).toBe(true);
    expect(looksLikeUrl('manhastro.net/manga/x')).toBe(true);
  });
});

describe('fontes dinâmicas do Importer', async () => {
  const { toSupportedSource } = await import('../src/lib/server/importer-supported-sources');
  it('aceita um domínio vindo de importer_sources e recusa um site fora da lista', () => {
    const hosts = { 'animy.net': 'animy' };
    expect(parsePriorityLink('https://animy.net/obra/bungou-stray-dogs', '', hosts)).toMatchObject({ kind: 'source', provider: 'animy' });
    expect(parsePriorityLink('https://curumangas.com/manga/x', '', hosts)).toMatchObject({ kind: 'error', error: expect.stringMatching(/não suportado \(curumangas\.com\)/) });
  });
  it('monta domínio, situação e exemplo real', () => {
    expect(toSupportedSource({ id: 'ler999', name: 'Ler999', base_url: 'https://www.ler999.blogspot.com/', enabled: true, status: 'ACTIVE', health: 'HEALTHY', source_work_id: 'https://ler999.blogspot.com/2023/04/x.html|X' }))
      .toMatchObject({ host: 'ler999.blogspot.com', availability: 'disponivel', example: 'https://ler999.blogspot.com/2023/04/x.html' });
    expect(toSupportedSource({ id: 'a', name: 'A', base_url: 'https://a.com', enabled: true, status: 'ACTIVE', health: 'DEGRADED', source_slug: 'obra-x' }))
      .toMatchObject({ availability: 'instavel', example: 'https://a.com/…/obra-x' });
    expect(toSupportedSource({ id: 'b', name: 'B', base_url: 'https://b.com', enabled: false, status: 'DISABLED' })).toMatchObject({ availability: 'desativada', example: null });
  });
});
