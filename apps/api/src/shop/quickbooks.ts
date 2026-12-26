// Journal entries as QuickBooks Online's import wants them: no database, so it's unit-tested.
import { fromUnits, toUnits } from './post.js';

export type ExportEntry = { id: string; date: string; memo: string | null; lines: { account: string; amount: string; description: string | null }[] };
export const QB_HEADER = ['Journal No', 'Journal Date', 'Account Name', 'Debits', 'Credits', 'Description'];
/** QuickBooks takes files of under 1,000 rows. */
const MAX_ROWS = 950;

const abs = (u: bigint) => (u < 0n ? -u : u);
/** Ten-thousandths rounded half away from zero to whole cents. */
const cents = (u: bigint) => ((abs(u) + 50n) / 100n) * 100n * (u < 0n ? -1n : 1n);

/** One entry's rows in whole cents. Stock costs carry fractions of a cent; the largest line takes what rounding leaves, so it still balances. */
function rows(e: ExportEntry): string[][] {
  const amounts = e.lines.map((l) => cents(toUnits(l.amount)));
  const off = amounts.reduce((s, a) => s + a, 0n);
  if (off !== 0n) {
    const big = amounts.reduce((b, a, i) => (abs(a) > abs(amounts[b]) ? i : b), 0);
    amounts[big] -= off;
  }
  return e.lines.flatMap((l, i) => {
    const a = amounts[i];
    if (a === 0n) return [];
    const money = fromUnits(abs(a)).slice(0, -2); // '12.3400' → '12.34'
    return [[e.id, e.date, l.account, a > 0n ? money : '', a < 0n ? money : '', l.description ?? e.memo ?? '']];
  });
}

/** Files of rows (without the header), split between entries, never inside one. */
export function quickbooksFiles(entries: ExportEntry[], maxRows = MAX_ROWS) {
  const files: string[][][] = [];
  for (const e of entries) {
    const r = rows(e);
    if (!r.length) continue;
    const last = files.at(-1);
    if (last && last.length + r.length <= maxRows) last.push(...r);
    else files.push(r);
  }
  return files;
}
