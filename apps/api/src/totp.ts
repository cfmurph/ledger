import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Time-based one-time codes (RFC 6238), as made by Google Authenticator, 1Password, Authy and others.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function toBase32(buf: Buffer) {
  let bits = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  return (bits.match(/.{1,5}/g) ?? []).map((c) => B32[parseInt(c.padEnd(5, '0'), 2)]).join('');
}

function fromBase32(s: string) {
  const bits = [...s.replace(/=+$/, '').toUpperCase()].map((c) => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
}

export const newSecret = () => toBase32(randomBytes(20));

/** The 6-digit code for a 30-second time step. */
export function totp(secret: string, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** The time step a code belongs to, allowing one step of clock drift either way; null if it doesn't match. */
export function verifyTotp(secret: string, code: string, now = Date.now()) {
  const t = Math.floor(now / 30_000);
  if (!/^\d{6}$/.test(code)) return null;
  for (const step of [t - 1, t, t + 1]) if (timingSafeEqual(Buffer.from(totp(secret, step)), Buffer.from(code))) return step;
  return null;
}

// Secrets are stored encrypted (AES-256-GCM) with SECRET_KEY, so a copy of the database alone can't make codes.
// server.ts refuses to start without SECRET_KEY outside local dev; the fallback is for dev and tests only.
const key = () => createHash('sha256').update(process.env.SECRET_KEY ?? 'dev-only-secret-key').digest();

export function seal(secret: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}

export function unseal(sealed: string) {
  const [iv, tag, data] = sealed.split('.').map((p) => Buffer.from(p, 'base64url'));
  const d = createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

/** Ten one-time backup codes like "k7wq2-mx9fa", for signing in without the phone. */
export const newBackupCodes = () => Array.from({ length: 10 }, () => toBase32(randomBytes(7)).slice(0, 10).toLowerCase().replace(/^(.{5})/, '$1-'));
export const hashBackupCode = (code: string) => createHash('sha256').update(code.replace(/[^a-z2-7]/gi, '').toLowerCase()).digest('hex');
