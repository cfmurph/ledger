import { describe, expect, it } from 'vitest';
import type { Account } from '../api';
import { accountFor, bankEntries, buildAccounts, buildOpening, finalize, freeCode, matchAccount, payeeKey, tableTxns, uncategorized, unknownRefs } from './build';
import { autoMap } from './mapping';
import type { Table } from './readers';

const autoMapBank = (t: Table) => autoMap(t.headers, 'bank');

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
  expect(accountFor('6100 Travel', 'expense')).toEqual({ code: '6100', name: 'Travel', type: 'expense' });
  expect(accountFor('6100', 'expense')).toEqual({ code: '6100', name: '6100', type: 'expense' });
  expect(accountFor('Meals & Entertainment', 'expense')).toEqual({ code: 'IMP-1', name: 'Meals & Entertainment', type: 'expense' });
});

it('moves generated account numbers off ones already in use', () => {
  // An earlier import made IMP-1 "Meals"; a new unknown "Travel" must not reuse it (its entries would post to Meals).
  const taken = new Set(['IMP-1', '3900', '0100', '0101']);
  expect(freeCode('IMP-1', taken)).toBe('IMP-2');
  expect(freeCode('IMP-1', taken)).toBe('IMP-3'); // two new accounts in one import
  expect(freeCode('3900', taken)).toBe('3901');
  expect(freeCode('0100', taken)).toBe('0102');
  expect(freeCode('6999', taken)).toBe('6999');
  expect(freeCode('X', new Set(['X']))).toBe('X-1');
});

it('rejects entries that do not balance or reference unknown accounts', () => {
  const draft = (lines: { ref: string; amount: string }[]) => ({ row: 3, date: '2026-01-01', externalId: 'x', lines });
  expect(finalize([draft([{ ref: '1000', amount: '5' }, { ref: '5000', amount: '-4' }])], resolve).issues).toEqual([
    { row: 3, message: 'Debits and credits differ by 1.0000.' },
  ]);
  expect(finalize([draft([{ ref: '1000', amount: '5' }, { ref: 'Travel', amount: '-5' }])], resolve).issues[0].message).toMatch(/Unknown account “Travel”/);
});

describe('bank transactions', () => {
  const bankOpts = { ...opts, dateFormat: 'mdy' as const, flipSigns: false };

  it('reads money in/out columns whether "out" is written positive or negative', () => {
    const t = table(['Date', 'Payee', 'Out', 'In'], [['12/01/2026', 'Landlord', '1,800.00', ''], ['12/02/2026', 'Bank fee', '-5.00', ''], ['12/03/2026', 'Client', '', '1250.5'], ['bad', 'x', '1', ''], ['12/04/2026', 'Nothing', '', '']]);
    const { txns, issues } = tableTxns(t, { date: 0, description: 1, moneyOut: 2, moneyIn: 3 }, bankOpts);
    expect(txns.map((x) => [x.date, x.payee, x.amount])).toEqual([
      ['2026-12-01', 'Landlord', '-1800.0000'],
      ['2026-12-02', 'Bank fee', '-5.0000'],
      ['2026-12-03', 'Client', '1250.5000'],
    ]);
    expect(issues.map((i) => [i.row, i.message])).toEqual([[4, 'Unreadable date “bad”.'], [5, 'Zero amount.']]);
  });

  it('keys rows by content, so repeated bank references ("POS") don\'t hide each other', () => {
    const t = table(['Date', 'Description', 'Amount', 'Reference'], [['12/01/2026', 'Rent', '-900', 'RENT'], ['01/01/2027', 'Rent', '-900', 'RENT']]);
    const { txns } = tableTxns(t, autoMapBank(t), bankOpts);
    const ids = bankEntries(txns, 'id:1', 'csv:1', uncategorized).map((e) => e.externalId);
    expect(new Set(ids).size).toBe(2);
  });

  it('flips signs for card exports that show charges as positive', () => {
    const t = table(['Date', 'Description', 'Amount'], [['12/01/2026', 'Software', '299.99'], ['12/05/2026', 'Payment', '-386.39']]);
    const { txns } = tableTxns(t, { date: 0, description: 1, amount: 2 }, { ...bankOpts, flipSigns: true });
    expect(txns.map((x) => x.amount)).toEqual(['-299.9900', '386.3900']);
  });

  it('keys identical rows by occurrence, stable across re-imports, and uses transaction ids when present', () => {
    const coffee = { row: 1, date: '2026-12-01', amount: '-4.7500', payee: 'Starbucks' };
    const txns = [coffee, { ...coffee, row: 2 }, { row: 3, date: '2026-12-02', amount: '10.0000', payee: 'Refund', key: 'ref:TX9' }];
    const a = bankEntries(txns, 'id:1', 'csv:1', uncategorized);
    const b = bankEntries(txns, 'id:1', 'csv:1', uncategorized);
    expect(a.map((e) => e.externalId)).toEqual(b.map((e) => e.externalId));
    expect(new Set(a.map((e) => e.externalId)).size).toBe(3);
    expect(a[2].externalId).toBe('csv:1:ref:TX9');
    expect(a[0].lines).toEqual([
      { ref: 'id:1', amount: '-4.7500', description: 'Starbucks' },
      { ref: 'Uncategorized Expense', amount: '4.7500', description: 'Starbucks' },
    ]);
    expect(a[2].lines[1].ref).toBe('Uncategorized Income');
  });

  it('groups payees by their first words', () => {
    expect(payeeKey('STARBUCKS #1234 SEATTLE')).toBe('starbucks');
    expect(payeeKey('STARBUCKS #0987')).toBe('starbucks');
    expect(payeeKey('ACME CORP PAYROLL & FEES')).toBe('acme');
    expect(payeeKey('Landlord Property Mgmt')).toBe('landlord');
    expect(payeeKey('SQ *BLUE BOTTLE #12')).toBe('blue');
    expect(payeeKey('TST* Bistro 22')).toBe('bistro');
    expect(payeeKey('12345')).toBe('(no description)');
  });
});
