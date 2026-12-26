// One day's books as a QuickBooks journal entry: no database or network, so it's unit-tested.
import { toUnits } from './post.js';

export type DayTotal = { account_id: string; code: string; name: string; type: 'asset' | 'liability' | 'equity' | 'income' | 'expense'; amount: string };

const abs = (u: bigint) => (u < 0n ? -u : u);
const toCents = (u: bigint) => ((abs(u) + 50n) / 100n) * (u < 0n ? -1n : 1n);

/** Each account's net for the day in whole cents (debit +). The largest takes what rounding leaves, so it balances. */
export function dayLines(totals: DayTotal[]) {
  const lines = totals.map((t) => ({ ...t, cents: toCents(toUnits(t.amount)) }));
  const off = lines.reduce((s, l) => s + l.cents, 0n);
  if (off !== 0n) lines.reduce((b, l) => (abs(l.cents) > abs(b.cents) ? l : b)).cents -= off;
  return lines.filter((l) => l.cents !== 0n);
}

export function journalEntry(date: string, batchId: string, lines: ReturnType<typeof dayLines>, qboAccount: Map<string, string>) {
  return {
    TxnDate: date,
    DocNumber: `LEDGER-${batchId}`,
    PrivateNote: `Ledger summary for ${date}`,
    Line: lines.map((l) => ({
      Amount: Number(abs(l.cents)) / 100, // QuickBooks takes a JSON number; two decimals survive it
      Description: l.name,
      DetailType: 'JournalEntryLineDetail',
      JournalEntryLineDetail: { PostingType: l.cents > 0n ? 'Debit' : 'Credit', AccountRef: { value: qboAccount.get(l.account_id)! } },
    })),
  };
}

export const CLASSIFICATION = { asset: 'Asset', liability: 'Liability', equity: 'Equity', income: 'Revenue', expense: 'Expense' } as const;

/** The QuickBooks type for an account Ledger adds there. QuickBooks doesn't allow colons or double quotes in names. */
export function newAccount(a: Pick<DayTotal, 'code' | 'name' | 'type'>, taken: Set<string>) {
  const AccountType =
    a.type === 'asset' ? (['1000', '1010'].includes(a.code) ? 'Bank' : 'Other Current Asset') : a.type === 'expense' ? (a.code === '5000' ? 'Cost of Goods Sold' : 'Expense') : { liability: 'Other Current Liability', equity: 'Equity', income: 'Income' }[a.type];
  const clean = a.name.replace(/[:"]/g, ' ').slice(0, 80).trim();
  let Name = clean;
  for (let i = 1; taken.has(Name.toLowerCase()); i++) Name = `${clean} (Ledger${i > 1 ? ` ${i}` : ''})`;
  return { Name, AccountType };
}
