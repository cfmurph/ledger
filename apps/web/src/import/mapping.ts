// Which columns hold which fields, for each kind of import.
import type { AccountType } from '../api';

export const kinds = {
  bank: 'Bank or card transactions',
  accounts: 'Chart of accounts',
  journal: 'Journal entries / general ledger',
  opening: 'Opening balances',
};
export type Kind = keyof typeof kinds;

type Field = { key: string; label: string; required?: boolean; synonyms: string[] };
const DATE = ['date', 'transaction date', 'trans date', 'posted date', 'posting date', 'value date', 'entry date'];

export const fields: Record<Kind, Field[]> = {
  accounts: [
    { key: 'code', label: 'Account number', required: true, synonyms: ['account id', 'account number', 'account no', 'acct no', 'number', 'code', 'account code', 'no'] },
    { key: 'name', label: 'Account name', required: true, synonyms: ['account description', 'account name', 'name', 'description', 'title'] },
    { key: 'type', label: 'Account type', required: true, synonyms: ['account type', 'type', 'category', 'class', 'classification'] },
  ],
  opening: [
    { key: 'account', label: 'Account', required: true, synonyms: ['account', 'account id', 'account number', 'account name', 'g/l account', 'gl account', 'code'] },
    { key: 'balance', label: 'Balance', synonyms: ['balance', 'opening balance', 'ending balance', 'amount'] },
    { key: 'debit', label: 'Debit', synonyms: ['debit', 'debit amount', 'dr'] },
    { key: 'credit', label: 'Credit', synonyms: ['credit', 'credit amount', 'cr'] },
  ],
  bank: [
    { key: 'date', label: 'Date', required: true, synonyms: DATE },
    { key: 'description', label: 'Description / payee', required: true, synonyms: ['description', 'payee', 'name', 'merchant', 'details', 'narrative', 'transaction description', 'memo'] },
    { key: 'amount', label: 'Amount (+ in, − out)', synonyms: ['amount', 'transaction amount', 'value', 'net amount'] },
    { key: 'moneyIn', label: 'Money in', synonyms: ['deposit', 'deposits', 'credit', 'credits', 'money in', 'paid in', 'inflow', 'credit amount'] },
    { key: 'moneyOut', label: 'Money out', synonyms: ['withdrawal', 'withdrawals', 'debit', 'debits', 'money out', 'paid out', 'outflow', 'debit amount'] },
    { key: 'reference', label: 'Transaction ID', synonyms: ['transaction id', 'fitid', 'reference', 'ref', 'reference number', 'id'] },
  ],
  journal: [
    { key: 'date', label: 'Date', required: true, synonyms: DATE },
    { key: 'reference', label: 'Entry number / reference', synonyms: ['reference', 'ref', 'journal no', 'journal number', 'entry no', 'entry number', 'transaction number', 'trans no', 'num', 'doc no', 'number'] },
    { key: 'account', label: 'Account', required: true, synonyms: ['g/l account', 'gl account', 'account', 'account id', 'account number', 'account code', 'account name'] },
    { key: 'description', label: 'Description', synonyms: ['description', 'memo', 'line description', 'details', 'narrative'] },
    { key: 'amount', label: 'Amount (+ debit, − credit)', synonyms: ['amount', 'net amount', 'signed amount'] },
    { key: 'debit', label: 'Debit', synonyms: ['debit', 'debit amount', 'debit amt', 'dr'] },
    { key: 'credit', label: 'Credit', synonyms: ['credit', 'credit amount', 'credit amt', 'cr'] },
  ],
};

export type Mapping = Record<string, number | undefined>;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9/ ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Exact synonym matches first, then headers that contain a synonym; each column is used once. */
export function autoMap(headers: string[], kind: Kind): Mapping {
  const hs = headers.map(norm);
  const used = new Set<number>();
  const map: Mapping = {};
  for (const pass of ['exact', 'contains'] as const) {
    for (const f of fields[kind]) {
      if (map[f.key] !== undefined) continue;
      for (const syn of f.synonyms) {
        const i = hs.findIndex((h, j) => !used.has(j) && (pass === 'exact' ? h === syn : h.split(' ').length > 1 && h.includes(syn)));
        if (i >= 0) {
          map[f.key] = i;
          used.add(i);
          break;
        }
      }
    }
  }
  return map;
}

/** Missing required fields, plus "need an amount" rules that span two columns. */
export function mappingProblems(kind: Kind, m: Mapping): string[] {
  const has = (k: string) => m[k] !== undefined;
  const out = fields[kind].filter((f) => f.required && !has(f.key)).map((f) => `Choose a column for ${f.label}.`);
  if (kind === 'bank' && !has('amount') && !has('moneyIn') && !has('moneyOut')) out.push('Choose an Amount column, or Money in / Money out.');
  if ((kind === 'journal' || kind === 'opening') && !has(kind === 'opening' ? 'balance' : 'amount') && !has('debit') && !has('credit'))
    out.push(`Choose ${kind === 'opening' ? 'a Balance' : 'an Amount'} column, or Debit / Credit.`);
  return out;
}

/** Guesses the import kind from which fields a file's headers can fill. */
export function suggestKind(headers: string[]): Kind {
  const score = (k: Kind) => {
    const m = autoMap(headers, k);
    return mappingProblems(k, m).length ? -1 : Object.keys(m).length;
  };
  const order: Kind[] = ['journal', 'accounts', 'bank', 'opening'];
  return order.reduce((best, k) => (score(k) > score(best) ? k : best), order[0]);
}

const typeWords: [AccountType, string[]][] = [
  ['liability', ['liabilit', 'payable', 'a/p', 'credit card', 'loan', 'line of credit', 'mortgage', 'accrued']],
  ['equity', ['equity', 'capital', 'retained earnings', 'drawing', 'owner']],
  ['income', ['income', 'revenue', 'sales']],
  ['expense', ['expense', 'cost of', 'cogs', 'depreciation expense', 'purchases']],
  ['asset', ['asset', 'bank', 'cash', 'checking', 'chequing', 'savings', 'receivable', 'a/r', 'inventory', 'prepaid', 'depreciation', 'equipment']],
];

/**
 * Codes other programs export. Sage 50 US chart of accounts uses numbers; QuickBooks IIF uses short codes
 * (BANK, AR, OCASSET, FIXASSET, AP, COGS… already match the keywords below).
 * shortcut: Sage numbers are from Sage's import docs, not a real export; confirm against a sample file.
 */
const typeCodes: Record<string, AccountType> = {
  ...Object.fromEntries(['0', '1', '2', '4', '5', '6', '8'].map((c) => [c, 'asset' as const])),
  ...Object.fromEntries(['10', '12', '14', 'ccard', 'ocliab', 'ltliab'].map((c) => [c, 'liability' as const])),
  ...Object.fromEntries(['16', '18', '19'].map((c) => [c, 'equity' as const])),
  ...Object.fromEntries(['21', 'inc', 'exinc'].map((c) => [c, 'income' as const])),
  ...Object.fromEntries(['23', '24', 'exp', 'exexp'].map((c) => [c, 'expense' as const])),
};

/** 'Credit Card' → liability, 'Cost of Goods Sold' → expense … Exact type names win; then keywords, liabilities first. */
export function accountType(raw: string): AccountType | null {
  const s = raw.trim().toLowerCase();
  if (typeCodes[s]) return typeCodes[s];
  const exact = (['asset', 'liability', 'equity', 'income', 'expense'] as AccountType[]).find((t) => s === t || s === `${t}s`);
  if (exact) return exact;
  if (s === 'ar') return 'asset';
  if (s === 'ap') return 'liability';
  return typeWords.find(([, words]) => words.some((w) => s.includes(w)))?.[0] ?? null;
}
