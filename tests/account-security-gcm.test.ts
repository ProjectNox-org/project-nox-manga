import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret } from '../src/lib/server/account-security';

// B-048: GCM decryption must require the full 16-byte tag (truncated tags weaken forgery resistance).
const env = { AUTH_SECRET: 'test-only-gcm-secret' };

describe('account-security TOTP secret encryption', () => {
  it('round-trips', () => {
    expect(decryptSecret(encryptSecret('JBSWY3DPEHPK3PXP', env), env)).toBe('JBSWY3DPEHPK3PXP');
  });
  it('rejects a truncated auth tag', () => {
    const [iv, tag, ct] = encryptSecret('JBSWY3DPEHPK3PXP', env).split('.');
    const short = Buffer.from(tag, 'base64').subarray(0, 4).toString('base64');
    expect(() => decryptSecret([iv, short, ct].join('.'), env)).toThrow();
  });
});
