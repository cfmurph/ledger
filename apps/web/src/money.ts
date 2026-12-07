// Exact money math in the browser: amounts as BigInt ten-thousandths, matching numeric(19,4) on the server.
const SCALE = 10000n;

/** '12.5' → 125000n. Returns null for anything that isn't a plain decimal with ≤ 4 places. */
export function toUnits(s: string): bigint | null {
  const m = /^(-?)(\d*)(?:\.(\d{0,4}))?$/.exec(s.trim());
  if (!m || (!m[2] && !m[3])) return null;
  const units = BigInt(m[2] || '0') * SCALE + BigInt((m[3] ?? '').padEnd(4, '0'));
  return m[1] ? -units : units;
}

/** 125000n → '12.5000', the string form the API accepts. */
export function fromUnits(u: bigint): string {
  const abs = u < 0n ? -u : u;
  return `${u < 0n ? '-' : ''}${abs / SCALE}.${(abs % SCALE).toString().padStart(4, '0')}`;
}

const display = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 });
/** Formats an API amount string for display. Intl formats decimal strings exactly, without a float round-trip. */
export const fmt = (s: string) => display.format(s as `${number}`);
