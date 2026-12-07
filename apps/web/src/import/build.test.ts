import { describe, expect, it } from 'vitest';
import type { Account } from '../api';
import { accountFor, buildAccounts, buildOpening, finalize, matchAccount, unknownRefs } from './build';
import type { Table } from './readers';

const table = (headers: string[], rows: string[][]): Table => ({ kind: 'table', format: 'CSV', headers, rows });
const accounts: Account[] = [
  { id: '1', code: '1000', name: 'Checking', type: 'asset' },
  { id: '2', code: '2000', name: 'Credit card', type: 'liability' },
  { id: '3', code: '3900', name: 'Opening Balance Equity', type: 'equity' },
  { id: '4', code: '5000', name: 'Rent', type: 'expense' },
];
const opts = { dateFormat: 'ymd' as const, decimalComma: false, date: '2026-01-01' };
const resolve = (ref: string) => matchAccount(ref, accounts);

it('builds accounts and flags bad rows', () => {
  const t = table(['No', 'Name', 'Type'], [['1000', 'Checking', 'Bank'], ['', 'Nameless', 'Bank'], ['9', 'Odd', 'Widgets']]);
  const { accounts: out, issues } = buildAccounts(t, { code: 0, name: 1, type: 2 });
  expect(out).toEqual([{ code: '1000', name: 'Checking', type: 'asset' }]);
  expect(issues.map((i) => i.row)).toEqual([2, 3]);
});

describe('opening balances', () => {
  it('uses natural signs for a Balance column and balances against Opening Balance Equity', () => {
    const t = table(['Account', 'Balance'], [['1000', '5,000.00'], ['Credit card', '1200'], ['Rent', '0'], ['Nope', 'abc']]);
    const { entries, issues } = buildOpening(t, { account: 0, balance: 1 }, opts);
    expect(issues).toEqual([{ row: 4, message: 'Amount isn’t a number.' }]);
    const done = finalize(entries, resolve);
    expect(done.issues).toEqual([]);
    expect(done.entries[0]).toMatchObject({ date: '2026-01-01', externalId: 'opening:2026-01-01' });
    // Checking +5000 (debit), card 1200 is a credit balance → -1200, equity takes the -3800 difference.
    expect(done.entries[0].lines.map((l) => [l.accountId, l.amount])).toEqual([['1', '5000.0000'], ['2', '-1200.0000'], ['3', '-3800.0000']]);
  });

  it('takes debit/credit columns as already signed', () => {
    const t = table(['Account', 'Debit', 'Credit'], [['1000', '100', ''], ['2000', '', '100']]);
    const done = finalize(buildOpening(t, { account: 0, debit: 1, credit: 2 }, opts).entries, resolve);
    expect(done.entries[0].lines.map((l) => l.amount)).toEqual(['100.0000', '-100.0000']); // balanced: no equity line
  });
});

it('matches accounts by number, name, "number · name", and Parent:Child', () => {
  expect(matchAccount('1000', accounts)?.id).toBe('1');
  expect(matchAccount('credit CARD', accounts)?.id).toBe('2');
  expect(matchAccount('1000 · Checking account', accounts)?.id).toBe('1');
  expect(matchAccount('5000 - Rent', accounts)?.id).toBe('4');
  expect(matchAccount('Expenses:Rent', accounts)?.id).toBe('4');
  expect(matchAccount('id:2', accounts)?.id).toBe('2');
  expect(matchAccount('Travel', accounts)).toBeUndefined();
});

it('lists unknown accounts and proposes new ones for them', () => {
  const entries = [{ row: 1, date: '2026-01-01', externalId: 'x', lines: [{ ref: '1000', amount: '1' }, { ref: '6100 Travel', amount: '-1' }, { ref: 'Meals', amount: '0' }] }];
  expect(unknownRefs(entries, accounts)).toEqual(['6100 Travel', 'Meals']);
  expect(accountFor('6100 Travel', 'expense', 1)).toEqual({ code: '6100', name: 'Travel', type: 'expense' });
  expect(accountFor('6100', 'expense', 1)).toEqual({ code: '6100', name: '6100', type: 'expense' });
  expect(accountFor('Meals & Entertainment', 'expense', 7)).toEqual({ code: 'IMP-7', name: 'Meals & Entertainment', type: 'expense' });
});

it('rejects entries that do not balance or reference unknown accounts', () => {
  const draft = (lines: { ref: string; amount: string }[]) => ({ row: 3, date: '2026-01-01', externalId: 'x', lines });
  expect(finalize([draft([{ ref: '1000', amount: '5' }, { ref: '5000', amount: '-4' }])], resolve).issues).toEqual([
    { row: 3, message: 'Debits and credits differ by 1.0000.' },
  ]);
  expect(finalize([draft([{ ref: '1000', amount: '5' }, { ref: 'Travel', amount: '-5' }])], resolve).issues[0].message).toMatch(/Unknown account “Travel”/);
});
