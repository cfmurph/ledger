import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { splitByShares } from '../src/tax.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

describe('GST', () => {
  it('fills the GST return from sales, booth rent and purchases, and records it once', async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    expect((await call('GET', '/company')).body.sales_tax_rate).toBe('0.05000'); // Alberta default
    expect((await call('PUT', '/settings', { name: 'test', timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: 'bad' })).status).toBe(400);
    await call('PUT', '/settings', { name: 'test', timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: '123456789rt0001' });

    const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '50' })).body.id;
    const bo = (await call('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '800' })).body.id;
    const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id; // taxable by default
    const gel = (await call('POST', '/products', { sku: 'GEL', name: 'Gel', price: '20' })).body.id;
    await call('POST', `/products/${gel}/receive`, { qty: 10, unit_cost: '8', gst: '4', paid_from: 'checking' });
    await call('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }, { product_id: gel }], tip: '10', method: 'cash' }); // GST 3.00
    const today = (await call('GET', '/close')).body.date as string;
    await call('POST', `/barbers/${bo}/rent/charge`, { month: today.slice(0, 7) }); // GST 40.00
    const supplies = (await call('GET', '/accounts')).body.find((a: { code: string }) => a.code === '6700').id;
    expect((await call('POST', '/expenses', { account_id: supplies, amount: '100', paid_from: 'checking' })).status).toBe(400); // no key
    const key = crypto.randomUUID();
    expect((await call('POST', '/expenses', { account_id: supplies, amount: '100', gst: '5', paid_from: 'checking', key })).status).toBe(201);
    expect((await call('POST', '/expenses', { account_id: supplies, amount: '100', gst: '5', paid_from: 'checking', key })).status).toBe(409); // double click
    const income = (await call('GET', '/accounts')).body.find((a: { code: string }) => a.code === '4000').id;
    expect((await call('POST', '/expenses', { key: crypto.randomUUID(), account_id: income, amount: '1', paid_from: 'cash' })).status).toBe(400);

    const from = `${today.slice(0, 7)}-01`;
    const r = (await call('GET', `/reports/gst?from=${from}&to=${today}`)).body;
    expect(r).toMatchObject({ line101: '860.0000', line105: '43.0000', line108: '9.0000', line109: '34.0000', paid: null });

    expect((await call('POST', '/reports/gst/pay', { from, to: today })).status).toBe(201);
    expect((await call('POST', '/reports/gst/pay', { from, to: today })).status).toBe(409);
    expect((await call('GET', `/reports/tax-pack?year=${today.slice(0, 4)}`)).body.gst).toEqual([{ from, to: today, filed: today }]);
    const overlap = await call('POST', '/reports/gst/pay', { from: today, to: `${today.slice(0, 7)}-28` }); // would count the same sales again
    expect(overlap.body.error).toBe(`this overlaps the GST return already recorded for ${from} to ${today}`);
    expect((await call('GET', `/reports/gst?from=${from}&to=${today}`)).body).toMatchObject({ line105: '43.0000', line109: '34.0000' }); // the payment isn't counted
    const tb = (await call('GET', '/reports/trial-balance')).body as { code: string; debit: string; credit: string }[];
    expect(tb.filter((t) => ['2100', '1410'].includes(t.code) && t.debit !== t.credit)).toEqual([]); // both cleared
  });
});

describe('entries reversed in the journal', () => {
  it("leaves a reversed pay run off the T4, and a reversed GST return out of the next one's numbers", async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    await call('PUT', '/settings', { name: 'test', timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: '123456789RT0001' });
    const sam = (await call('POST', '/staff', { name: 'Sam', pay_type: 'hourly', hourly_rate: '20' })).body.id;
    const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    await call('POST', '/sales', { staff_id: sam, items: [{ service_id: cut }], method: 'cash' }); // GST 2.00
    const today = (await call('GET', '/close')).body.date as string;
    const reverse = (entry: string) => call('POST', `/entries/${entry}/reverse`, { date: today });

    const wrong = (await call('POST', `/barbers/${sam}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash', hours: '10' })).body;
    expect((await reverse(wrong.entry_id)).status).toBe(201);
    await call('POST', `/barbers/${sam}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash', hours: '1' });
    expect((await call('GET', `/reports/tax-pack?year=${today.slice(0, 4)}`)).body.t4).toEqual([expect.objectContaining({ name: 'Sam', box14: '20.0000' })]);

    const period = { from: `${today.slice(0, 7)}-01`, to: today };
    const get = async () => (await call('GET', `/reports/gst?from=${period.from}&to=${period.to}`)).body;
    expect((await reverse((await call('POST', '/reports/gst/pay', period)).body.id)).status).toBe(201);
    expect(await get()).toMatchObject({ line105: '2.0000', paid: null });
    expect((await call('POST', '/reports/gst/pay', period)).status).toBe(201); // recorded again
    expect(await get()).toMatchObject({ line105: '2.0000', paid: { date: today } });
    expect((await call('GET', `/reports/tax-pack?year=${today.slice(0, 4)}`)).body.gst).toHaveLength(1);
  });

  it("won't reverse a sale's entry: that needs a refund", async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'hourly' })).body.id;
    const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    const sale = (await call('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }], method: 'cash' })).body;
    expect((await call('POST', `/entries/${sale.entry_id}/reverse`, { date: sale.date })).status).toBe(400);
    expect((await call('POST', `/sales/${sale.id}/refund`)).body.status).toBe('refunded');
  });
});

describe('year-end tax pack', () => {
  it('splits by percent shares to the cent, the last partner taking the leftover', () => {
    const u = (xs: { amount: bigint }[]) => xs.map((x) => Number(x.amount) / 10000);
    expect(u(splitByShares(1000100n, [{ name: 'A', share: '50' }, { name: 'B', share: '50' }]))).toEqual([50.01, 50]);
    expect(u(splitByShares(1000000n, [{ name: 'A', share: '33.33' }, { name: 'B', share: '33.33' }, { name: 'C', share: '33.34' }]))).toEqual([33.33, 33.33, 33.34]);
    expect(u(splitByShares(-1000100n, [{ name: 'A', share: '50' }, { name: 'B', share: '50' }]))).toEqual([-50.01, -50]);
  });

  it('builds the T2125, partner shares, T4 totals and loose ends for a year', async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    await call('PUT', '/settings', { name: 'test', timezone: 'America/Edmonton', salesTaxRate: '0' });
    const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '50' })).body.id;
    const bo = (await call('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '800', ei_applies: false })).body.id;
    const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    const gel = (await call('POST', '/products', { sku: 'GEL', name: 'Gel', price: '20' })).body.id;
    await call('POST', `/products/${gel}/receive`, { qty: 10, unit_cost: '8', paid_from: 'checking' });
    await call('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }, { product_id: gel }], tip: '10', method: 'cash' });
    const today = (await call('GET', '/close')).body.date as string;
    const year = Number(today.slice(0, 4));
    await call('POST', `/barbers/${bo}/rent/charge`, { month: today.slice(0, 7) });
    const accounts = (await call('GET', '/accounts')).body as { id: string; code: string }[];
    const acct = (code: string) => accounts.find((a) => a.code === code)!.id;
    await call('POST', '/expenses', { key: crypto.randomUUID(), account_id: acct('6500'), amount: '1000', paid_from: 'checking', date: `${year}-03-01` });
    const flyers = (await call('POST', '/accounts', { code: '6900', name: 'Flyers', type: 'expense' })).body.id;
    await call('POST', '/expenses', { key: crypto.randomUUID(), account_id: flyers, amount: '50', paid_from: 'cash' });
    await call('POST', `/barbers/${ana}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash', cpp: '1', ei: '0.5' });
    expect((await call('PUT', '/partners', { effective_from: `${year}-07-01`, partners: [{ name: 'Owner', share: '50' }, { name: 'Pat', share: '40' }] })).status).toBe(400);
    await call('PUT', '/partners', { effective_from: `${year}-07-01`, partners: [{ name: 'Owner', share: '50' }, { name: 'Pat', share: '50' }] });

    let pack = (await call('GET', `/reports/tax-pack?year=${year}`)).body;
    expect(pack.checks).toContain("6900 Flyers has no T2125 line, so it's counted as other expenses.");
    expect((await call('PUT', `/accounts/${flyers}/tax-line`, { tax_line: '8521' })).status).toBe(200);
    expect((await call('PUT', `/accounts/${acct('1000')}/tax-line`, { tax_line: '8521' })).status).toBe(404); // not income/expense
    expect((await call('PUT', `/accounts/${acct('4200')}/tax-line`, { tax_line: '9270' })).status).toBe(400); // income on an expense line
    expect((await call('PUT', `/accounts/${flyers}/tax-line`, { tax_line: '8230' })).status).toBe(400); // expense on an income line
    pack = (await call('GET', `/reports/tax-pack?year=${year}`)).body;

    const lines = (xs: { line: string; amount: string }[]) => Object.fromEntries(xs.map((x) => [x.line, x.amount]));
    expect(lines(pack.t2125.income)).toEqual({ '8000': '60.0000', '8230': '800.0000', '8299': '860.0000' });
    expect(lines(pack.t2125.cogs)).toEqual({ '8300': '0.0000', '8320': '80.0000', '8500': '72.0000', '8518': '8.0000', '8519': '852.0000' });
    expect(lines(pack.t2125.expenses)).toEqual({ '8521': '50.0000', '8910': '1000.0000', '9060': '21.7000', '9368': '1071.7000' });
    expect(pack.t2125.net).toBe('-219.7000'); // same as the P&L
    expect((await call('GET', `/reports/pnl?from=${year}-01-01&to=${year}-12-31`)).body.netIncome).toBe('-219.7000');
    // March rent is all the owner's; December's profit is split 50/50 with Pat.
    expect(pack.partners).toEqual([{ name: 'Owner', amount: '-609.8500' }, { name: 'Pat', amount: '390.1500' }]);
    expect(pack.t4).toEqual([{ name: 'Ana', box14: '30.0000', box16: '1.0000', box16a: '0.0000', box18: '0.5000', box22: '0.0000', box24: '30.0000', box26: '30.0000', employer_cpp: '1.0000', employer_ei: '0.7000' }]);
    expect(pack.renters).toEqual([{ name: 'Bo', rent_charged: '800.0000', paid_out: '0.0000' }]);
    expect(pack.checks).toEqual([
      '$3.20 of payroll deductions was still owing to CRA at year end.',
      'No stock count in December: count stock so closing inventory is right.',
      `Profit before ${year}-07-01 went to "Owner" because no shares were set before then; set shares from ${year}-01-01.`,
      "This is a partnership: each partner reports their share on their own T2125. A T5013 return is needed only above CRA's size thresholds.",
    ]);
  });

  it('adds standard accounts a shop made before they existed', async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    await db.deleteFrom('accounts').where('tenant_id', '=', s.tenantId).where('code', '=', '1410').execute(); // as if made before GST tracking
    const supplies = (await call('GET', '/accounts')).body.find((a: { code: string }) => a.code === '6700').id;
    expect((await call('POST', '/expenses', { key: crypto.randomUUID(), account_id: supplies, amount: '10', gst: '0.5', paid_from: 'cash' })).status).toBe(201);
    expect((await call('GET', '/accounts')).body.some((a: { code: string }) => a.code === '1410')).toBe(true);
  });

  it('gives two employees with the same name their own T4', async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    for (const rate of ['20', '25']) {
      const sam = (await call('POST', '/staff', { name: 'Sam', pay_type: 'hourly', hourly_rate: rate })).body.id;
      await call('POST', `/barbers/${sam}/payroll`, { key: crypto.randomUUID(), paid_from: 'cash', hours: '1' });
    }
    const year = (await call('GET', '/close')).body.date.slice(0, 4);
    const t4 = (await call('GET', `/reports/tax-pack?year=${year}`)).body.t4 as { name: string; box14: string }[];
    expect(t4.map((r) => r.box14).sort()).toEqual(['20.0000', '25.0000']);
  });
});
