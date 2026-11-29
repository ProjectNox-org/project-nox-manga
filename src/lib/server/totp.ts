import { createHmac, randomBytes } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let value = 0, bits = 0, result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { result += ALPHABET[(value >>> (bits -= 5)) & 31]; }
  }
  return bits ? result + ALPHABET[(value << (5 - bits)) & 31] : result;
}

export function base32Decode(input: string): Uint8Array {
  let value = 0, bits = 0; const bytes: number[] = [];
  for (const char of input.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '')) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error('Invalid base32 secret');
    value = (value << 5) | digit; bits += 5;
    if (bits >= 8) bytes.push((value >>> (bits -= 8)) & 255);
  }
  return Uint8Array.from(bytes);
}

export function generateTotpSecret(): string { return base32Encode(randomBytes(20)); }

export function totpUri({ secret, account, issuer }: { secret: string; account: string; issuer: string }): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function generateTotp(secret: string, step: number): string {
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String(((digest[offset] & 127) << 24 | digest[offset + 1] << 16 | digest[offset + 2] << 8 | digest[offset + 3]) % 1_000_000).padStart(6, '0');
}

export function verifyTotp(secret: string, code: string, { window = 1, lastUsedStep = null }: { window?: number; lastUsedStep?: number | null } = {}): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = Math.floor(Date.now() / 30_000);
  for (let offset = -window; offset <= window; offset++) {
    const step = now + offset;
    if ((lastUsedStep ?? -1) >= step) continue;
    if (generateTotp(secret, step) === code) return step;
  }
  return null;
}
