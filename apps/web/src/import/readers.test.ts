import { describe, expect, it } from 'vitest';
import { utils, write } from 'xlsx';
import { decode, parseDelimited, parseWorkbook } from './readers';

describe('parseDelimited', () => {
  it('reads CSV with quotes, commas inside fields, and a BOM', () => {
    const t = parseDelimited('﻿Date,Description,Amount\n2026-12-01,"Rent, December",-1800.00\n2026-12-03,Sale,"1,250.50"\n');
    expect(t.format).toBe('CSV');
    expect(t.headers).toEqual(['Date', 'Description', 'Amount']);
    expect(t.rows).toEqual([
      ['2026-12-01', 'Rent, December', '-1800.00'],
      ['2026-12-03', 'Sale', '1,250.50'],
    ]);
  });

  it('skips a bank preamble above the header', () => {
    const t = parseDelimited('Account,Chequing 1234\nStatement period,Dec 2026\n\nDate,Payee,Withdrawal,Deposit\n12/01/2026,Landlord,1800,\n12/03/2026,Client,,1250.50\n');
    expect(t.headers).toEqual(['Date', 'Payee', 'Withdrawal', 'Deposit']);
    expect(t.rows).toHaveLength(2);
  });

  it.each([
    ['\t', 'TSV'],
    [';', 'Semicolon-separated'],
    ['|', 'Pipe-separated'],
  ])('detects %j delimiters', (d, format) => {
    const t = parseDelimited(['Date', 'Amount', 'Memo'].join(d) + '\n' + ['2026-01-01', '1,5', 'x'].join(d) + '\n' + ['2026-01-02', '2,5', 'y'].join(d));
    expect(t.format).toBe(format);
    expect(t.rows[0]).toEqual(['2026-01-01', '1,5', 'x']);
  });
});

it('reads the first sheet of an Excel workbook as text', async () => {
  const ws = utils.aoa_to_sheet([
    ['Account ID', 'Account Description', 'Account Type'],
    ['1000', 'Checking', 'Cash'],
    [2000, 'Credit card', 'Credit Card'],
  ]);
  const wb = utils.book_new();
  utils.book_append_sheet(wb, ws, 'Accounts');
  const t = await parseWorkbook(write(wb, { type: 'array', bookType: 'xlsx' }));
  expect(t.format).toBe('Excel (Accounts)');
  expect(t.rows).toEqual([
    ['1000', 'Checking', 'Cash'],
    ['2000', 'Credit card', 'Credit Card'],
  ]);
});

it('falls back to Windows-1252 for non-UTF-8 files', () => {
  const bytes = new Uint8Array([0x43, 0x61, 0x66, 0xe9]); // "Café" in Windows-1252
  expect(decode(bytes.buffer)).toBe('Café');
});
