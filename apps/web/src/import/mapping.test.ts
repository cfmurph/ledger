import { expect, it } from 'vitest';
import { accountType, autoMap, mappingProblems, suggestKind } from './mapping';

it('maps columns by header synonyms, exact names first', () => {
  expect(autoMap(['Account ID', 'Account Description', 'Account Type'], 'accounts')).toEqual({ code: 0, name: 1, type: 2 });
  expect(autoMap(['Posted Date', 'Payee', 'Withdrawal', 'Deposit', 'Running Balance'], 'bank')).toEqual({
    date: 0, description: 1, moneyOut: 2, moneyIn: 3,
  });
  expect(autoMap(['Date', 'Reference', 'G/L Account', 'Description', 'Amount'], 'journal')).toEqual({
    date: 0, reference: 1, account: 2, description: 3, amount: 4,
  });
});

it('reports what is missing', () => {
  expect(mappingProblems('bank', { date: 0, description: 1 })).toEqual(['Choose an Amount column, or Money in / Money out.']);
  expect(mappingProblems('accounts', { code: 0 })).toHaveLength(2);
  expect(mappingProblems('journal', { date: 0, account: 1, debit: 2, credit: 3 })).toEqual([]);
});

it('suggests the import kind from headers', () => {
  expect(suggestKind(['Account ID', 'Account Description', 'Account Type'])).toBe('accounts');
  expect(suggestKind(['Date', 'Description', 'Amount'])).toBe('bank');
  expect(suggestKind(['Date', 'Reference', 'G/L Account', 'Description', 'Amount'])).toBe('journal');
  expect(suggestKind(['Account', 'Opening Balance'])).toBe('opening');
});

it.each([
  ['Bank', 'asset'], ['Accounts Receivable', 'asset'], ['Other Current Asset', 'asset'], ['Fixed Assets', 'asset'],
  ['Accounts Payable', 'liability'], ['Credit Card', 'liability'], ['Long Term Liability', 'liability'],
  ["Owner's Equity", 'equity'], ['Retained Earnings', 'equity'],
  ['Income', 'income'], ['Other Income', 'income'], ['Sales', 'income'],
  ['Cost of Goods Sold', 'expense'], ['Expenses', 'expense'], ['Other Expense', 'expense'],
  ['AR', 'asset'], ['AP', 'liability'], ['Accumulated Depreciation', 'asset'], ['Depreciation Expense', 'expense'],
])('account type %s → %s', (raw, want) => expect(accountType(raw)).toBe(want));

it('returns null for unknown types', () => expect(accountType('Widgets')).toBeNull());
