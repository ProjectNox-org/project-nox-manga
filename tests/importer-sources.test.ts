import { describe, expect, it } from 'vitest';
import { classifySourceError, errorHostMismatch, sourceState } from '../src/lib/importer-sources';

describe('importer source classification (M12)', () => {
  it('classifies the error texts the Importer actually writes (production, 2026-12-04)', () => {
    expect(classifySourceError('HTTP 403 from https://nocfsb.com/manga/lemon/')?.kind).toBe('forbidden');
    expect(classifySourceError('PAGE_HTTP_403')?.kind).toBe('forbidden');
    expect(classifySourceError('API_BLOCK')?.kind).toBe('forbidden');
    expect(classifySourceError('HTTP 429 Too Many Requests')?.kind).toBe('rate_limit');
    expect(classifySourceError('HTTP 502 Bad Gateway')?.kind).toBe('server');
    expect(classifySourceError('MangoToons HTTP 404 for https://api.mangotoons.com/x')?.kind).toBe('not_found');
    expect(classifySourceError('CHAPTER_MANIFEST_TIMEOUT')?.kind).toBe('timeout');
    expect(classifySourceError('The operation was aborted due to timeout')?.kind).toBe('timeout');
    expect(classifySourceError('fetch failed')?.kind).toBe('network');
    expect(classifySourceError('')).toBeNull();
  });

  it('flags an error on another domain, not on the same site or a subdomain', () => {
    expect(errorHostMismatch('https://nocturnesummer.xyz/', 'HTTP 403 from https://nocfsb.com/manga/lemon/')).toBe('nocfsb.com');
    expect(errorHostMismatch('https://mangotoons.com', 'HTTP 404 for https://api.mangotoons.com/x')).toBeNull();
    expect(errorHostMismatch('https://www.a.com', 'HTTP 403 from https://a.com/x')).toBeNull();
    expect(errorHostMismatch('https://a.com', 'fetch failed')).toBeNull();
  });

  it('never counts a waiting or disabled source as operational', () => {
    const now = Date.parse('2026-12-04T03:00:00Z');
    expect(sourceState({ enabled: false, status: 'ACTIVE', health_state: 'HEALTHY' }, now)).toBe('disabled');
    expect(sourceState({ enabled: true, status: 'ACTIVE', health_state: 'HEALTHY', cooldown_until: '2026-12-04T04:00:00Z' }, now)).toBe('cooldown');
    expect(sourceState({ enabled: true, status: 'ACTIVE', health_state: 'HEALTHY', source_cooldown_until: '2026-12-04T04:00:00Z' }, now)).toBe('cooldown');
    expect(sourceState({ enabled: true, status: 'COOLDOWN', health_state: 'HEALTHY', source_cooldown_until: '2026-12-03T00:00:00Z' }, now)).toBe('cooldown');
    expect(sourceState({ enabled: true, status: 'ACTIVE', health_state: 'HEALTHY', cooldown_until: '2026-12-03T00:00:00Z' }, now)).toBe('healthy');
    expect(sourceState({ enabled: true, status: 'ACTIVE' }, now)).toBe('unmeasured');
  });
});
