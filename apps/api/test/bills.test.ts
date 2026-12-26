import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function shop() {
  const s = await signup(app);
  const call = caller(app, s.cookie);
  await call('PUT', '/settings', { name: 'test', timezone: 'UTC', salesTaxRate: '0.05', gstNumber: '123456789RT0001' });
  const accounts = (await call('GET', '/accounts')).body as { id: string; code: string }[];
  const acct = (code: string) => accounts.find((a) => a.code === code)!.id;
  const bill = (over: object = {}) => call('POST', '/bills', { vendor: 'Hydro Co', account_id: acct('6500'), amount: '200', gst: '10', bill_date: day(0), due_date: day(14), key: randomUUID(), ...over });
  const books = async () => (await call('GET', '/books')).body;
  const list = async () => (await call('GET', '/bills')).body as { id: string; status: string; overdue: boolean }[];
  return { ...s, call, acct, bill, books, list };
}

describe('bills', () => {
  it('counts the cost now and the money when paid, once', async () => {
    const s = await shop();
    const { id } = (await s.bill()).body;
    expect(await s.books()).toMatchObject({ this_month: { expenses: '200.0000', net: '-200.0000' }, cash: '0.0000', owes: { bills: '210.0000', gst: '0.0000', total: '210.0000' }, left: '-210.0000' });
    expect(await s.list()).toEqual([expect.objectContaining({ id, status: 'open', total: '210.0000', overdue: false })]);

    expect((await s.call('POST', `/bills/${id}/pay`, { paid_from: 'checking' })).body).toEqual({ id, status: 'paid' });
    expect((await s.call('POST', `/bills/${id}/pay`, { paid_from: 'checking' })).body.error).toBe('this bill is already paid');
    expect((await s.call('POST', `/bills/${id}/void`, {})).status).toBe(400);
    expect(await s.books()).toMatchObject({ this_month: { expenses: '200.0000' }, cash: '-210.0000', owes: { bills: '0.0000' } });
  });

  it('voids a mistake, and reopens a bill when its payment is reversed in the journal', async () => {
    const s = await shop();
    const wrong = (await s.bill()).body.id;
    expect((await s.call('POST', `/bills/${wrong}/void`, {})).body.status).toBe('void');
    expect(await s.books()).toMatchObject({ this_month: { expenses: '0.0000' }, owes: { bills: '0.0000' } });

    const { id } = (await s.bill()).body;
    await s.call('POST', `/bills/${id}/pay`, { paid_from: 'cash' });
    const payment = (await s.call('GET', '/entries')).body.find((e: { memo: string }) => e.memo === 'Paid bill: Hydro Co');
    await s.call('POST', `/entries/${payment.id}/reverse`, { date: day(0) });
    expect((await s.list())[0]).toMatchObject({ id, status: 'open' });
    expect((await s.call('POST', `/bills/${id}/pay`, { paid_from: 'cash' })).status).toBe(200);
  });

  it('flags overdue bills, and refuses bad ones and repeats', async () => {
    const s = await shop();
    await s.bill({ bill_date: day(-30), due_date: day(-1) });
    expect((await s.list())[0].overdue).toBe(true);
    const key = randomUUID();
    expect((await s.bill({ key })).status).toBe(201);
    expect((await s.bill({ key })).status).toBe(409);
    expect((await s.bill({ amount: '0' })).body.error).toBe('enter an amount');
    expect((await s.bill({ bill_date: day(2) })).status).toBe(400);
    expect((await s.bill({ due_date: day(-1) })).status).toBe(400);
    expect((await s.bill({ account_id: s.acct('1000') })).body.error).toBe('choose an expense account');
  });

  it("claims a bill's GST in the period of its date, and keeps bills inside the shop", async () => {
    const s = await shop();
    const { id } = (await s.bill()).body;
    expect((await s.call('GET', `/reports/gst?from=${day(0)}&to=${day(0)}`)).body.line108).toBe('10.0000');
    const other = await shop();
    expect(await other.list()).toEqual([]);
    expect((await other.call('POST', `/bills/${id}/pay`, { paid_from: 'cash' })).status).toBe(404);
  });
});
