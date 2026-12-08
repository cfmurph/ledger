import { expect, it } from 'vitest';
import { toBase32, totp, verifyTotp } from '../src/totp.js';

// RFC 6238 test secret "12345678901234567890"; the RFC's 8-digit codes end in these 6 digits.
const secret = toBase32(Buffer.from('12345678901234567890'));

it('makes the RFC 6238 codes', () => {
  expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  expect(totp(secret, Math.floor(59 / 30))).toBe('287082');
  expect(totp(secret, Math.floor(1111111109 / 30))).toBe('081804');
  expect(totp(secret, Math.floor(2000000000 / 30))).toBe('279037');
});

it('accepts a code one step early or late, and nothing else', () => {
  const now = 1111111109_000;
  const step = Math.floor(now / 30_000);
  expect(verifyTotp(secret, totp(secret, step - 1), now)).toBe(step - 1);
  expect(verifyTotp(secret, totp(secret, step + 1), now)).toBe(step + 1);
  expect(verifyTotp(secret, totp(secret, step + 2), now)).toBeNull();
  expect(verifyTotp(secret, '12345', now)).toBeNull();
});
