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

/** A journal line's Debit/Credit boxes → signed API amount (debit +, credit −). null unless exactly one is a positive amount. */
export function lineAmount(debit: string, credit: string): string | null {
  const d = toUnits(debit || '0');
  const c = toUnits(credit || '0');
  if (d === null || c === null || d < 0n || c < 0n || (d > 0n) === (c > 0n)) return null;
  return fromUnits(d - c);
}

/** Exact sum of API amount strings. */
export const sum = (amounts: string[]) => fromUnits(amounts.reduce((s, a) => s + (toUnits(a) ?? 0n), 0n));

/** Trial-balance debit/credit → balance in the account's natural sign (assets and expenses are debit-normal). */
export function naturalBalance(type: string, debit: string, credit: string): string {
  const net = (toUnits(debit) ?? 0n) - (toUnits(credit) ?? 0n);
  return fromUnits(type === 'asset' || type === 'expense' ? net : -net);
}

const display = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 });
/** Formats an API amount string for display. Intl formats decimal strings exactly, without a float round-trip. */
export const fmt = (s: string) => display.format(s as `${number}`);

const dollars = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'CAD', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 4 });
/** The same with a dollar sign, everywhere but the accountant's tables. */
export const money = (s: string) => dollars.format(s as `${number}`);

/** amount × rate (a decimal string like '0.0825'), rounded half-up to the cent. Mirrors the API's sale pricing. */
export function timesRate(amount: string, rate: string): string {
  const [i, f = ''] = rate.split('.');
  const n = (toUnits(amount) ?? 0n) * BigInt(i + f);
  const d = 10n ** BigInt(f.length) * 100n;
  return fromUnits(((2n * n + d) / (2n * d)) * 100n);
}
