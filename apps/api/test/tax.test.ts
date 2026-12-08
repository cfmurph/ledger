import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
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
    expect((await call('POST', '/expenses', { account_id: supplies, amount: '100', gst: '5', paid_from: 'checking' })).status).toBe(201);
    const income = (await call('GET', '/accounts')).body.find((a: { code: string }) => a.code === '4000').id;
    expect((await call('POST', '/expenses', { account_id: income, amount: '1', paid_from: 'cash' })).status).toBe(400);

    const from = `${today.slice(0, 7)}-01`;
    const r = (await call('GET', `/reports/gst?from=${from}&to=${today}`)).body;
    expect(r).toMatchObject({ line101: '860.0000', line105: '43.0000', line108: '9.0000', line109: '34.0000', paid: null });

    expect((await call('POST', '/reports/gst/pay', { from, to: today })).status).toBe(201);
    expect((await call('POST', '/reports/gst/pay', { from, to: today })).status).toBe(409);
    expect((await call('GET', `/reports/gst?from=${from}&to=${today}`)).body).toMatchObject({ line105: '43.0000', line109: '34.0000' }); // the payment isn't counted
    const tb = (await call('GET', '/reports/trial-balance')).body as { code: string; debit: string; credit: string }[];
    expect(tb.filter((t) => ['2100', '1410'].includes(t.code) && t.debit !== t.credit)).toEqual([]); // both cleared
  });
});
