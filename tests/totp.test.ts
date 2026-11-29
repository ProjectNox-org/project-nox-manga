import { describe, expect, it } from 'vitest';
import { base32Encode, generateTotp } from '../src/lib/server/totp';
const secret = base32Encode(new TextEncoder().encode('12345678901234567890'));
describe('RFC 6238 TOTP', () => {
  it.each([[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']])('matches T=%s', (time, code) => expect(generateTotp(secret, Math.floor(Number(time) / 30))).toBe(code));
});
