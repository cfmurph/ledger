import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { Account } from '../api';
import { buildAccounts, buildJournal, finalize, matchAccount } from './build';
import { parseIif } from './iif';
import { accountType, autoMap, suggestKind } from './mapping';
import { parseDelimited, parseText } from './readers';
import type { Table } from './readers';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const opts = { dateFormat: 'mdy' as const, decimalComma: false, date: '2026-01-01' };

it('maps a Sage 50 chart of accounts export, numeric type codes included', () => {
  const t = parseDelimited(fixture('sage50-coa.csv')) as Table;
  expect(suggestKind(t.headers)).toBe('accounts');
  const { accounts, issues } = buildAccounts(t, autoMap(t.headers, 'accounts'));
  expect(issues).toEqual([]);
  expect(accounts.map((a) => `${a.code}:${a.type}`)).toEqual(['10200:asset', '11000:asset', '20000:liability', '39005:equity', '40000:income', '50000:expense', '64000:expense']);
});

it('groups a Sage 50 general journal by reference and date, and flags the unbalanced one', () => {
  const t = parseDelimited(fixture('sage50-gl.csv')) as Table;
  expect(suggestKind(t.headers)).toBe('journal');
  const { entries, issues } = buildJournal(t, autoMap(t.headers, 'journal'), opts, 'sage50');
  expect(issues).toEqual([]);
  expect(entries.map((e) => [e.date, e.lines.length, e.memo])).toEqual([
    ['2026-11-30', 2, 'Office supplies'],
    ['2026-12-01', 3, 'Invoice 3001 receipt'],
    ['2026-12-02', 2, 'Printer'],
  ]);
  expect(entries.every((e) => /^sage50:[0-9a-f]+:1$/.test(e.externalId))).toBe(true);
  // The same export again gets the same ids, so a re-import skips it.
  expect(buildJournal(t, autoMap(t.headers, 'journal'), opts, 'sage50').entries.map((e) => e.externalId)).toEqual(entries.map((e) => e.externalId));
  const accounts: Account[] = ['10200', '40000', '64000'].map((code) => ({ id: code, code, name: code, type: 'asset' }));
  const done = finalize(entries, (r) => matchAccount(r, accounts));
  expect(done.entries).toHaveLength(2);
  expect(done.issues).toEqual([{ row: 6, message: 'Debits and credits differ by 1.0000.' }]);
});

it('without a reference column, splits consecutive rows into entries where they balance', () => {
  const t: Table = { kind: 'table', format: 'CSV', headers: ['Date', 'Account', 'Debit', 'Credit'], rows: [
    ['12/01/2026', 'Rent', '100', ''], ['12/01/2026', 'Checking', '', '100'],
    ['12/01/2026', 'Rent', '50', ''], ['12/01/2026', 'Checking', '', '50'],
    ['', '', '', ''], ['12/02/2026', 'Rent', '5', ''],
  ] };
  const { entries } = buildJournal(t, { date: 0, account: 1, debit: 2, credit: 3 }, opts, 'csv');
  expect(entries.map((e) => e.lines.map((l) => l.amount))).toEqual([['100.0000', '-100.0000'], ['50.0000', '-50.0000'], ['5.0000']]);
});

it('keeps two systems\' entry "1" on the same date apart', () => {
  const file = (amount: string): Table => ({ kind: 'table', format: 'CSV', headers: ['Date', 'Ref', 'Account', 'Amount'], rows: [
    ['01/31/2026', '1', 'Rent', amount], ['01/31/2026', '1', 'Checking', `-${amount}`],
  ] });
  const m = { date: 0, reference: 1, account: 2, amount: 3 };
  const id = (amount: string) => buildJournal(file(amount), m, opts, 'csv').entries[0].externalId;
  expect(id('100')).not.toBe(id('250'));
  expect(id('100')).toBe(id('100'));
});

it('reads IIF accounts and transactions, keyed stably', () => {
  const text = fixture('sample.iif');
  const iif = parseText(text);
  expect(iif.kind).toBe('iif');
  const p = parseIif(text);
  expect(p.issues).toEqual([]);
  expect(p.accounts).toEqual([
    { code: '1000', name: 'Checking', type: 'asset' },
    { code: '6200', name: 'Utilities:Electric', type: 'expense' },
    { code: 'IIF-3', name: 'Sales', type: 'income' },
    { code: '2000', name: 'Visa', type: 'liability' },
  ]);
  expect(p.entries.map((e) => [e.date, e.memo, e.lines.map((l) => `${l.ref} ${l.amount}`)])).toEqual([
    ['2026-12-02', 'November power', ['Checking -142.1800', 'Utilities:Electric 142.1800']],
    ['2026-12-04', 'Client deposit', ['Checking 1200.0000', 'Sales -1200.0000']],
  ]);
  expect(parseIif(text).entries.map((e) => e.externalId)).toEqual(p.entries.map((e) => e.externalId));
  expect(parseIif('!TRNS\tDATE\tACCNT\tAMOUNT\nTRNS\tbad\tChecking\t1\nSPL\t\tX\t-1\nENDTRNS\n').issues[0].message).toMatch(/Unreadable date/);
});

it('knows QuickBooks IIF and Sage 50 type codes', () => {
  expect(['CCARD', 'OCLIAB', 'LTLIAB', 'INC', 'EXINC', 'EXP', 'EXEXP', 'OCASSET', 'FIXASSET', 'COGS', '24', '0'].map(accountType)).toEqual(
    ['liability', 'liability', 'liability', 'income', 'income', 'expense', 'expense', 'asset', 'asset', 'expense', 'expense', 'asset'],
  );
});
