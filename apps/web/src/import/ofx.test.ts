import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { isOfx, parseOfx } from './ofx';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'latin1');

it('reads an OFX 1.x SGML bank statement', () => {
  const o = parseOfx(fixture('bank-v1.ofx'));
  expect(o).toMatchObject({ accountId: '5550001234', currency: 'CAD', issues: [] });
  expect(o.format).toBe('OFX 1.x statement');
  expect(o.transactions).toEqual([
    { date: '2026-11-03', amount: '-4.7500', fitid: '202611030001', payee: 'STARBUCKS #1234', memo: 'Coffee' },
    { date: '2026-11-05', amount: '-4.7500', fitid: '202611050001', payee: 'STARBUCKS #0987', memo: '' },
    { date: '2026-11-10', amount: '2500.0000', fitid: '202611100001', payee: 'ACME CORP PAYROLL & FEES', memo: '' },
    { date: '2026-11-15', amount: '-1800.0000', fitid: '202611150001', payee: 'LANDLORD PROPERTY MGMT', memo: '' },
  ]);
});

it('reads an OFX 2.x XML credit card statement (QFX)', () => {
  const o = parseOfx(fixture('card-v2.qfx'), 'QFX');
  expect(o.format).toBe('QFX 2.x credit card statement');
  expect(o.accountId).toBe('4111111111111111');
  expect(o.transactions.map((t) => [t.date, t.amount, t.fitid])).toEqual([
    ['2026-12-01', '-299.9900', 'CC-1'],
    ['2026-12-02', '-86.4000', 'CC-2'],
    ['2026-12-05', '386.3900', 'CC-3'],
  ]);
});

it('refuses a download that holds several accounts instead of merging them', () => {
  const one = fixture('bank-v1.ofx');
  const stmt = one.slice(one.indexOf('<STMTRS>'), one.indexOf('</STMTRS>') + 9);
  expect(() => parseOfx(one.replace(stmt, stmt + stmt))).toThrow(/holds 2 accounts/);
});

it('sniffs OFX content and reports unreadable transactions', () => {
  expect(isOfx(fixture('bank-v1.ofx'))).toBe(true);
  expect(isOfx('Date,Amount\n')).toBe(false);
  const o = parseOfx('<OFX><STMTTRN><DTPOSTED>garbage<TRNAMT>1</STMTTRN></OFX>');
  expect(o.issues).toEqual(['Transaction 1: unreadable date or amount.']);
});
