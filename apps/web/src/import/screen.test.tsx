// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { fireEvent } from '@testing-library/react';
import { expect, it } from 'vitest';
import { call, field, fill, newShop, press, refuse, see, stub, tick, visit } from '../testing';

const file = (name: string, text?: string) => new File([text ?? readFileSync(`src/import/fixtures/${name}`)], name);
async function drop(...files: File[]) {
  await see('Drop files here');
  const zone = document.querySelector('.dropzone')!;
  fireEvent.dragOver(zone);
  fireEvent.dragLeave(zone);
  fireEvent.drop(zone, { dataTransfer: { files } });
}

it('imports a bank file: account, categories, and nothing twice', async () => {
  await newShop();
  await visit('/import');
  await drop(file('bank.csv'));
  await see('Choose which account this statement is for.');
  await fill('Statement for account', '1000 · Checking');
  await tick('Flip signs');
  await tick('Flip signs');
  await tick('Amounts use a decimal comma');
  await tick('Amounts use a decimal comma');
  await fill('Date format', 'mdy');
  await press('Continue');
  await see('Categorize by payee');
  await fill('Category for Interest', '4000 · Service income');
  await press('Import');
  await see(/bank\.csv: \d+ entr(y|ies) imported/);
  await drop(file('bank.csv'));
  await fill('Statement for account', '1000 · Checking');
  await press('Continue');
  expect((await field('Category for Interest')).value).toMatch(/^id:/); // remembered
  await press('Import');
  await see(/skipped as already imported/);
});

it('imports an OFX statement and remembers its account', async () => {
  await newShop();
  await visit('/import');
  await drop(file('bank-v1.ofx'), file('bank-v1.ofx'));
  await fill('Statement for account', '1000 · Checking');
  await press('Continue');
  await press('Back');
  await press('Continue');
  await press('Import');
  await see(/entr(y|ies) imported/);
  await press('Continue');
  await see('Review & import');
});

it('imports accounts, opening balances, a ledger and a QuickBooks file', async () => {
  await newShop();
  await visit('/import');
  await drop(file('accounts.csv'));
  await fill("What’s in this file?", 'accounts');
  await fill('Column for Account type', '');
  await see(/Account type/);
  await fill('Column for Account type', 'Account Type');
  await press('Continue');
  await press('Import');
  await see(/accounts added/);
  await drop(file('opening-balances.csv'));
  await fill("What’s in this file?", 'opening');
  await fill('Balances as of', '2026-01-01');
  await press('Continue');
  await press('Import');
  await see('1 entry imported');
  await drop(file('sage50-gl.csv'));
  await fill("What’s in this file?", 'journal');
  await press('Continue');
  await see('Accounts not in your chart');
  await fill('What to do with 64000', 'New expense account');
  await fill('What to do with 40000', '4000 · Service income');
  await press('Import');
  await see(/sage50-gl\.csv: \d+ entries imported/);
  stub(/GET \/api\/accounts$/, () => new Promise((r) => setTimeout(r, 300)).then(async () => Response.json(await call('GET', '/accounts')))); // a slow connection
  await drop(file('sample.iif'));
  await press('Import');
  await see(/sample\.iif: \d+ accounts added/);
  expect((await call('GET', '/accounts')).some((a: { name: string }) => a.name === 'Utilities:Electric')).toBe(true);
});

it('says why a file could not be used, and moves on', async () => {
  await newShop();
  await visit('/import');
  await drop(file('broken.xlsx', 'not really a spreadsheet'), file('empty.csv', 'Date,Description,Amount\n'), file('sample.iif'), file('bank.csv'), file('accounts.csv'));
  await press(/^Skip/);
  await press(/^Skip/);
  await press('Skip this file');
  await press('Skip this file');
  await fill("What’s in this file?", 'accounts');
  await press('Continue');
  stub(/import\/accounts/, refuse('server is busy'));
  await press('Import');
  await see('server is busy');
});
