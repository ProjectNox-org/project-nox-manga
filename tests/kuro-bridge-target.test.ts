import { describe, expect, it } from 'vitest';
import { _isAllowedBridgeTarget } from '../src/routes/api/internal/importer/kuro-bridge/+server';

describe('kuro-bridge target allowlist (B-052)', () => {
  it('accepts allowlisted https hosts', () => {
    expect(_isAllowedBridgeTarget('https://cdn.kuromangas.com/a/b.webp')).toBe(true);
    expect(_isAllowedBridgeTarget('https://nexustoons.com/api?x=1')).toBe(true);
  });
  it.each([
    'https://kuromangas.com.evil.tld/x',
    'https://kuromangas.com@127.0.0.1/x',
    'https://nexustoons.com:8443/x',
    'http://kuromangas.com/x',
    'https://169.254.169.254/latest',
    'not a url',
    42
  ])('rejects %s', (u) => expect(_isAllowedBridgeTarget(u)).toBe(false));
});
