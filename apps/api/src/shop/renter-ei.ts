// EI for self-employed barbers and hairdressers who rent a chair. No database, so every rule here is unit-tested.
// The shop pays both shares: Insurable Earnings and Collection of Premiums Regulations, "Barbering or Hairdressing Establishments".
import { mulToCents, toUnits } from './post.js';

// shortcut: rates outside Quebec, which has its own; add each new year's when they're announced in September.
export const EI_RATES: Record<string, { rate: string; max: string }> = {
  '2025': { rate: '1.64', max: '65700' },
  '2026': { rate: '1.63', max: '68900' },
  '2027': { rate: '1.64', max: '70800' },
};

const DAY = 86400000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);

/** The Sunday-to-Saturday weeks whose Saturday falls in the month, so every week belongs to exactly one month. */
export function monthWeeks(month: string) {
  const first = Date.parse(`${month}-01T00:00:00Z`);
  const weeks: { from: string; to: string }[] = [];
  for (let t = first + (6 - new Date(first).getUTCDay()) * DAY; iso(t).startsWith(month); t += 7 * DAY) weeks.push({ from: iso(t - 6 * DAY), to: iso(t) });
  return weeks;
}

/** The latest month whose weeks have all ended by `today`. */
export function latestMonth(today: string) {
  const month = today.slice(0, 7);
  if (monthWeeks(month).at(-1)!.to <= today) return month;
  return iso(Date.parse(`${month}-01T00:00:00Z`) - DAY).slice(0, 7);
}

/** Dollars rounded to the nearest whole one, in units. */
const nearestDollar = (n: bigint, d: bigint) => ((2n * n + d * 10000n) / (2n * d * 10000n)) * 10000n;

/** A week's insurable earnings when expenses aren't known: days × 1/390 of the yearly maximum, at most 1/78 of it. */
export const weekInsurable = (days: number, max: string) => nearestDollar(toUnits(max) * BigInt(Math.min(days, 5)), 390n); // 1/78 = 5/390

/** Insurable earnings and both premiums. `soFar`: what's already insured this year, which counts toward the maximum. */
export function renterEi(p: { days: number[] } | { net: string }, year: { rate: string; max: string }, soFar: bigint) {
  const earned = 'net' in p ? toUnits(p.net) : p.days.reduce((t, d) => t + weekInsurable(d, year.max), 0n);
  const room = toUnits(year.max) - soFar;
  const insurable = earned < room ? earned : room > 0n ? room : 0n;
  const premium = mulToCents(insurable, year.rate, 100n);
  return { insurable, premium, employer: mulToCents(premium, '1.4') };
}
