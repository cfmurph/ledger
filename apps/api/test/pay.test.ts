import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db, withTenant } from '../src/db.js';
import { createEntry } from '../src/entries.js';
import { shopAccounts } from '../src/sales.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

async function setup() {
  const s = await signup(app);
  const call = caller(app, s.cookie);
  await call('PUT', '/settings', { name: 'test', timezone: 'America/Chicago', salesTaxRate: '0' });
  const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '45' })).body.id;
  const bo = (await call('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '900' })).body.id;
  const cy = (await call('POST', '/staff', { name: 'Cy', pay_type: 'hourly' })).body.id;
  const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
  const sell = (staff_id: string, tip: string) => call('POST', '/sales', { staff_id, items: [{ service_id: cut }], tip, method: 'cash' });
  const { today } = { today: (await call('GET', '/close')).body.date as string };
  const statement = async () =>
    Object.fromEntries(
      (await call('GET', `/barbers/statement?from=${today}&to=${today}`)).body.map((r: Record<string, string>) => [r.name, { tips: r.tips, earnings: r.earnings, paid: r.paid, owed: r.owed, rent_due: r.rent_due }]),
    );
  const tb = async () =>
    Object.fromEntries(
      (await call('GET', '/reports/trial-balance')).body
        .filter((r: { debit: string; credit: string }) => r.debit !== r.credit)
        .map((r: { code: string; debit: string; credit: string }) => [r.code, (Number(r.debit) - Number(r.credit)).toFixed(2)]),
    );
  return { ...s, call, ana, bo, cy, cut, sell, today, statement, tb };
}

describe('barber pay', () => {
  it("totals a commission barber's tips and cut, nets refunds, and pays them once", async () => {
    const s = await setup();
    await s.sell(s.ana, '8');
    const refunded = (await s.sell(s.ana, '5')).body;
    expect((await s.call('POST', `/sales/${refunded.id}/refund`)).body).toMatchObject({ status: 'refunded' });
    expect((await s.statement()).Ana).toEqual({ tips: '8.0000', earnings: '18.0000', paid: '0.0000', owed: '26.0000', rent_due: '0.0000' });

    expect((await s.call('POST', `/barbers/${s.ana}/pay`, { paid_from: 'cash' })).body.error).toBe('Ana is an employee; run payroll instead');
    expect((await s.call('POST', `/barbers/${s.ana}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash' })).status).toBe(201);
    expect((await s.statement()).Ana).toMatchObject({ paid: '26.0000', owed: '0.0000' });
    expect((await s.call('POST', `/barbers/${s.ana}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash' })).body.error).toBe('nothing to pay Ana');
    const tb = await s.tb();
    expect([tb['2200'], tb['2300'], tb['1010']]).toEqual([undefined, undefined, '22.00']); // 48 in, 26 out
  });

  it('withholds CPP, EI and income tax on payroll, adds the employer share, and remits it to CRA', async () => {
    const s = await setup();
    const dan = (await s.call('POST', '/staff', { name: 'Dan', pay_type: 'hourly', hourly_rate: '20' })).body.id;
    await s.sell(s.ana, '10'); // owed: 18 commission + 10 tips
    expect((await s.call('POST', `/barbers/${s.ana}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash', cpp: '29', ei: '0.5' })).body.error).toBe('deductions are more than the pay');
    expect((await s.call('POST', `/barbers/${s.bo}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash' })).status).toBe(400);

    const ana = (await s.call('POST', `/barbers/${s.ana}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash', cpp: '1', ei: '0.5', tax: '2' })).body;
    expect(ana).toMatchObject({ earnings: '28.0000', wages: '0.0000', gross: '28.0000', net: '24.5000', employer_cpp: '1.0000', employer_ei: '0.7000' });
    expect((await s.call('POST', `/barbers/${dan}/payroll`, { paid_from: 'cash', hours: '1' })).status).toBe(400); // no key: refused, so a retry can't pay twice
    const pay = { paid_from: 'cash', hours: '7.5', cpp: '7.5', ei: '2.4', tax: '10', key: crypto.randomUUID() };
    const dan1 = (await s.call('POST', `/barbers/${dan}/payroll`, pay)).body;
    expect((await s.call('POST', `/barbers/${dan}/payroll`, pay)).body.error).toBe('Dan was already paid'); // double click: hours aren't paid twice
    expect(dan1).toMatchObject({ wages: '150.0000', gross: '150.0000', net: '130.1000', employer_ei: '3.3600' });

    expect((await s.call('GET', '/payroll/remittance')).body).toEqual({ cpp: '17.0000', ei: '6.9600', tax: '12.0000', total: '35.9600' });
    expect((await s.call('POST', '/payroll/remittance')).status).toBe(201);
    expect((await s.call('POST', '/payroll/remittance')).status).toBe(400);
    const tb = await s.tb();
    expect([tb['2200'], tb['2300'], tb['2410'], tb['2420'], tb['2430']]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(tb).toMatchObject({ '1010': '-104.60', '1000': '-35.96', '6300': '150.00', '6310': '12.56' });
  });

  it('charges booth rent once a month and takes it from cash or earnings', async () => {
    const s = await setup();
    expect((await s.call('POST', `/barbers/${s.bo}/rent/charge`, { month: '2026-12' })).status).toBe(201);
    expect((await s.call('POST', `/barbers/${s.bo}/rent/charge`, { month: '2026-12' })).status).toBe(409);
    expect((await s.call('POST', `/barbers/${s.cy}/rent/charge`, { month: '2026-12' })).status).toBe(400);
    await s.sell(s.bo, '5');
    expect((await s.statement()).Bo).toMatchObject({ tips: '5.0000', earnings: '40.0000', owed: '45.0000', rent_due: '900.0000' });

    expect((await s.call('POST', `/barbers/${s.bo}/rent/receive`, { amount: '46', from: 'earnings' })).status).toBe(400); // more than owed
    await s.call('POST', `/barbers/${s.bo}/rent/receive`, { amount: '45', from: 'earnings' }); // 40 from sales, 5 from tips
    const twice = await Promise.all([1, 2].map(() => s.call('POST', `/barbers/${s.bo}/rent/receive`, { amount: '855', from: 'checking' }))); // a double click
    expect(twice.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await s.statement()).Bo).toMatchObject({ paid: '45.0000', owed: '0.0000', rent_due: '0.0000' });
    const tb = await s.tb();
    expect(tb).toMatchObject({ '4200': '-900.00', '1000': '855.00', '1010': '45.00' });
    expect([tb['2200'], tb['2300']]).toEqual([undefined, undefined]); // each liability cleared, not offset against the other
  });

  it("pays out a booth renter's sales and tips once, with no deductions", async () => {
    const s = await setup();
    await s.sell(s.bo, '5');
    expect((await s.call('POST', `/barbers/${s.bo}/pay`, { paid_from: 'cash' })).status).toBe(201);
    expect((await s.statement()).Bo).toMatchObject({ paid: '45.0000', owed: '0.0000' });
    expect((await s.call('POST', `/barbers/${s.bo}/pay`, { paid_from: 'cash' })).body.error).toBe('nothing owed to Bo'); // double click
    const tb = await s.tb();
    expect([tb['2200'], tb['2300'], tb['1010']]).toEqual([undefined, undefined, undefined]); // 45 in, 45 out
  });

  it('shows a barber only their own statement', async () => {
    const s = await setup();
    const email = `ana${Date.now()}@test.dev`;
    await s.call('POST', `/staff/${s.ana}/login`, { email, password: 'ana-password' });
    const login = await app.inject({ method: 'POST', url: '/login', payload: { email, password: 'ana-password' } });
    const ana = caller(app, String(login.headers['set-cookie']).split(';')[0]);
    expect((await ana('GET', `/barbers/statement?from=${s.today}&to=${s.today}`)).body.map((r: { name: string }) => r.name)).toEqual(['Ana']);
    expect((await ana('POST', `/barbers/${s.ana}/pay`, { paid_from: 'cash' })).status).toBe(403);
  });
});

describe('bi-weekly pay and the monthly cap', () => {
  const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

  it("caps the shop's cut of a commission barber's sales each month, whatever the payment type", async () => {
    const s = await setup();
    await s.call('PUT', `/staff/${s.ana}`, { name: 'Ana', pay_type: 'commission', commission_pct: '45', commission_cap: '50' });
    const sell = (method: string) => s.call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method });
    // $40 cuts at 45%: the shop keeps 22, 22, then only the 6 left under its $50 cap, then nothing.
    const commissions = [];
    for (const method of ['cash', 'etransfer', 'cash', 'etransfer']) commissions.push((await sell(method)).body.commission);
    expect(commissions).toEqual(['18.0000', '18.0000', '34.0000', '40.0000']);
    const [ana] = (await s.call('GET', `/barbers/statement?from=${s.today}&to=${s.today}`)).body.filter((r: { name: string }) => r.name === 'Ana');
    expect(ana).toMatchObject({ earnings: '110.0000', commission_cap: '50.0000', shop_cut_month: '50.0000', by_method: { cash: '80.0000', etransfer: '80.0000', card: '0.0000' } });
    expect((await s.tb())['1000']).toBe('80.00'); // e-transfers land in the bank, not the drawer
  });

  it('pays a period once, only for what was earned by its last day', async () => {
    const s = await setup();
    expect((await s.call('GET', '/barbers/pay-period')).body).toBeNull(); // no schedule yet
    await s.call('PUT', '/settings', { name: 'test', timezone: 'America/Chicago', salesTaxRate: '0', payPeriodStart: shift(s.today, -20) });
    expect((await s.call('GET', '/barbers/pay-period')).body).toEqual({ from: shift(s.today, -20), to: shift(s.today, -7), payday: shift(s.today, -6) });
    expect((await s.call('GET', '/barbers/pay-period?offset=1')).body.to).toBe(shift(s.today, 7)); // the period running now

    await s.sell(s.bo, '0'); // a booth renter's $40 sale today
    const pay = (through: string) => s.call('POST', `/barbers/${s.bo}/pay`, { paid_from: 'checking', through });
    expect((await pay(shift(s.today, -7))).body.error).toBe('nothing owed to Bo'); // earned after that period: waits for its own
    expect((await pay(s.today)).status).toBe(201);
    expect((await pay(s.today)).body.error).toBe(`Bo is already paid for the period ending ${s.today}`);
    await s.sell(s.bo, '0');
    expect((await pay(shift(s.today, 14))).status).toBe(201); // the next period pays only the new sale
    expect((await s.call('GET', `/barbers/statement?from=${s.today}&to=${s.today}`)).body.find((r: { name: string }) => r.name === 'Bo')).toMatchObject({
      paid: '80.0000',
      owed: '0.0000',
      paid_for_period: true,
    });

    await s.sell(s.ana, '5');
    const payroll = () => s.call('POST', `/barbers/${s.ana}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash', through: s.today });
    expect((await payroll()).body).toMatchObject({ earnings: '23.0000' });
    expect((await payroll()).body.error).toBe(`Ana is already paid for the period ending ${s.today}`);
  });
});

describe('after a mistake is reversed', () => {
  it('pays the period, or charges the rent, again', async () => {
    const s = await setup();
    const undo = async (r: { body: { id: string; entry_id?: string } }) => expect((await s.call('POST', `/entries/${r.body.entry_id ?? r.body.id}/reverse`, { date: s.today })).status).toBe(201);
    const row = async (name: string, to = s.today) => (await s.call('GET', `/barbers/statement?from=${to}&to=${to}`)).body.find((r: { name: string }) => r.name === name);
    await s.sell(s.bo, '0');
    const pay = () => s.call('POST', `/barbers/${s.bo}/pay`, { paid_from: 'cash', through: s.today });
    await undo(await pay());
    expect(await row('Bo')).toMatchObject({ paid: '0.0000', owed: '40.0000', paid_for_period: false });
    expect((await pay()).status).toBe(201);
    expect((await pay()).status).toBe(409);
    expect(await row('Bo')).toMatchObject({ paid: '40.0000', owed: '0.0000', paid_for_period: true });

    await s.sell(s.ana, '5');
    const payroll = () => s.call('POST', `/barbers/${s.ana}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash', through: s.today });
    const first = await payroll();
    await undo(first);
    expect((await payroll()).body.earnings).toBe(first.body.earnings);
    expect((await payroll()).status).toBe(409);

    const rent = () => s.call('POST', `/barbers/${s.bo}/rent/charge`, { month: s.today.slice(0, 7) });
    const charged = await rent();
    await undo(charged);
    expect((await rent()).status).toBe(201);
    expect((await rent()).status).toBe(409);
    const once = (charged.body.lines as { amount: string }[])[0].amount;
    expect((await s.call('GET', `/reports/tax-pack?year=${s.today.slice(0, 4)}`)).body.renters).toEqual([{ name: 'Bo', rent_charged: once, paid_out: '40.0000' }]);
  });
});

describe('paying a period late', () => {
  it("doesn't pay the same earnings again in the next period", async () => {
    const s = await setup();
    const day = (n: number) => new Date(Date.parse(`${s.today}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
    // $40 Bo earned 10 days ago (booked straight to the ledger: sales are always dated today).
    await withTenant(s.tenantId, 'test', async (trx) => {
      const acct = await shopAccounts(trx);
      await createEntry(trx, { date: day(-10), memo: 'old sale', externalId: `test:${s.bo}`, source: 'shop', lines: [{ accountId: acct.cash, amount: '40' }, { accountId: acct.dueToBarbers, amount: '-40', staffId: s.bo }] }, true);
    });
    const pay = (through: string) => s.call('POST', `/barbers/${s.bo}/pay`, { paid_from: 'cash', through });
    expect((await pay(day(-8))).status).toBe(201); // the period ending 8 days ago, paid today
    expect((await pay(day(-1))).body.error).toBe('nothing owed to Bo'); // the next period ended before that payout was made
  });
});

describe('daily close', () => {
  it('books the counted cash against what the drawer should hold, once a day', async () => {
    const s = await setup();
    await s.sell(s.cy, '8');
    expect((await s.call('GET', '/close')).body).toMatchObject({ opening: '0.0000', cash_in: '48.0000', cash_out: '0.0000', expected: '48.0000', closed: false });
    const close = await s.call('POST', '/close', { date: s.today, counted: '47' });
    expect(close.body).toMatchObject({ difference: '-1.0000', closed: true });
    expect(await s.tb()).toMatchObject({ '1010': '47.00', '6600': '1.00' });
    expect((await s.call('POST', '/close', { date: s.today, counted: '47' })).status).toBe(409);
    expect((await s.call('GET', '/close')).body).toMatchObject({ expected: '48.0000', closed: true }); // the day's own count isn't movement
  });
});
