import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

async function shop() {
  const s = await signup(app);
  return { ...s, call: caller(app, s.cookie) };
}

describe('team and catalog', () => {
  it('saves a barber with weekly hours, and replaces the hours on update', async () => {
    const { call } = await shop();
    const hours = [
      { weekday: 2, start_time: '09:00', end_time: '17:00' },
      { weekday: 3, start_time: '10:00', end_time: '18:00' },
    ];
    const res = await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '40', hours });
    expect(res.status).toBe(201);
    await call('PUT', `/staff/${res.body.id}`, { name: 'Ana', pay_type: 'booth_rent', rent_amount: '800', hours: hours.slice(1) });
    const [ana] = (await call('GET', '/staff')).body;
    expect(ana).toMatchObject({ pay_type: 'booth_rent', rent_amount: '800.0000', hours: [{ weekday: 3, start_time: '10:00:00' }] });

    const twice = await call('POST', '/staff', { name: 'B', pay_type: 'hourly', hours: [hours[0], hours[0]] });
    expect(twice.status).toBe(400);
    expect((await call('PUT', '/staff/999999', { name: 'x', pay_type: 'hourly' })).status).toBe(404);
  });

  it('gives a barber a login that can read the catalog but not the books', async () => {
    const owner = await shop();
    const staff = await owner.call('POST', '/staff', { name: 'Bo', pay_type: 'hourly' });
    const email = `bo${Date.now()}@test.dev`;
    expect((await owner.call('POST', `/staff/${staff.body.id}/login`, { email, password: 'bo-password' })).status).toBe(201);
    expect((await owner.call('POST', `/staff/${staff.body.id}/login`, { email, password: 'bo-password' })).status).toBe(409);
    await owner.call('POST', '/services', { name: 'Cut', minutes: 30, price: '40', taxable: false });

    const login = await app.inject({ method: 'POST', url: '/login', payload: { email, password: 'bo-password' } });
    const bo = caller(app, String(login.headers['set-cookie']).split(';')[0]);
    expect((await bo('GET', '/me')).body).toMatchObject({ role: 'barber' });
    expect((await bo('GET', '/services')).body.map((s: { name: string }) => s.name)).toEqual(['Cut']);
    expect((await bo('POST', '/services', { name: 'Free', minutes: 5, price: '0' })).status).toBe(403);
    expect((await bo('GET', '/accounts')).status).toBe(403);

    // Another shop can't hand out logins for this shop's staff.
    const other = await shop();
    expect((await other.call('POST', `/staff/${staff.body.id}/login`, { email: 'x@test.dev', password: 'whatever1' })).status).toBe(404);
  });

  it('keeps product SKUs unique within a shop only', async () => {
    const a = await shop();
    const b = await shop();
    const p = { sku: 'POM-1', name: 'Pomade', price: '22' };
    expect((await a.call('POST', '/products', p)).body).toMatchObject({ sku: 'POM-1', taxable: true, avg_cost: '0.0000' });
    expect((await a.call('POST', '/products', p)).status).toBe(409);
    expect((await b.call('POST', '/products', p)).status).toBe(201);
    expect((await a.call('POST', '/products', { ...p, sku: '', name: 'No SKU' })).body.sku).toBeNull();
    expect((await a.call('POST', '/products', { ...p, sku: 'X', price: '-1' })).status).toBe(400);
  });
});

describe('checkout and inventory', () => {
  async function setup() {
    const s = await shop();
    await s.call('PUT', '/settings', { name: 'test', timezone: 'America/Chicago', salesTaxRate: '0.0825', gstNumber: '123456789RT0001' });
    const ana = (await s.call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '45' })).body.id;
    const bo = (await s.call('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '900' })).body.id;
    const cut = (await s.call('POST', '/services', { name: 'Cut', minutes: 30, price: '40', taxable: false })).body.id;
    const pomade = (await s.call('POST', '/products', { name: 'Pomade', price: '22' })).body.id;
    // Net debit balance per account code, from posted entries.
    const tb = async () =>
      Object.fromEntries(
        (await s.call('GET', '/reports/trial-balance')).body
          .filter((r: { debit: string; credit: string }) => r.debit !== r.credit)
          .map((r: { code: string; debit: string; credit: string }) => [r.code, (Number(r.debit) - Number(r.credit)).toFixed(2)]),
      );
    const onHand = async () => (await s.call('GET', '/products')).body.find((p: { id: string }) => p.id === pomade).on_hand;
    return { ...s, ana, bo, cut, pomade, tb, onHand };
  }

  it('receives stock at a moving average cost, sells it, and refunds it', async () => {
    const s = await setup();
    await s.call('POST', `/products/${s.pomade}/receive`, { qty: 10, unit_cost: '9', paid_from: 'checking' });
    const second = await s.call('POST', `/products/${s.pomade}/receive`, { qty: 10, unit_cost: '10', paid_from: 'checking' });
    expect(second.body.avg_cost).toBe('9.5000');
    expect(await s.onHand()).toBe(20);

    const sale = await s.call('POST', '/sales', {
      staff_id: s.ana,
      customer: 'Jo',
      items: [{ service_id: s.cut }, { product_id: s.pomade, qty: 2 }],
      tip: '8',
      method: 'cash',
    });
    expect(sale.status).toBe(201);
    expect(sale.body).toMatchObject({ status: 'paid', subtotal: '84.0000', tax: '3.6300', tip: '8.0000', total: '95.6300' });
    expect(await s.onHand()).toBe(18);
    expect(await s.tb()).toEqual({
      '1000': '-190.00', // checking paid for stock
      '1010': '95.63', // cash drawer
      '1200': '171.00', // inventory 190 − 2 × 9.50
      '2100': '-3.63',
      '2200': '-8.00', // Ana's tip
      '2300': '-18.00', // Ana's 45% of 40
      '4000': '-40.00',
      '4100': '-44.00',
      '5000': '19.00',
      '6200': '18.00',
    });

    const refund = await s.call('POST', `/sales/${sale.body.id}/refund`);
    expect(refund.body.status).toBe('refunded');
    expect((await s.call('POST', `/sales/${sale.body.id}/refund`)).body.status).toBe('refunded'); // twice: no-op
    expect(await s.onHand()).toBe(20);
    expect(await s.tb()).toEqual({ '1000': '-190.00', '1200': '190.00' });
  });

  it("books a booth renter's services as owed to them, and leaves card sales open", async () => {
    const s = await setup();
    const sale = await s.call('POST', '/sales', { staff_id: s.bo, items: [{ service_id: s.cut }], tip: '5', method: 'cash' });
    expect(await s.tb()).toEqual({ '1010': '45.00', '2200': '-5.00', '2300': '-40.00' });
    expect(sale.body.lines).toMatchObject([{ name: 'Cut', amount: '40.0000' }]);

    const card = await s.call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'card' });
    expect(card.body).toMatchObject({ status: 'open', entry_id: null });
    expect((await s.call('POST', `/sales/${card.body.id}/refund`)).status).toBe(400);
    expect((await s.call('GET', '/sales')).body).toHaveLength(2);
  });

  it('charges no GST until the shop has a GST number', async () => {
    const s = await shop(); // new shops start at 5%
    const ana = (await s.call('POST', '/staff', { name: 'Ana', pay_type: 'hourly' })).body.id;
    const cut = (await s.call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    const sell = async () => (await s.call('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }], method: 'cash' })).body;
    expect(await sell()).toMatchObject({ tax: '0.0000', total: '40.0000' });
    await s.call('PUT', '/settings', { name: 'test', timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: '123456789RT0001' });
    expect(await sell()).toMatchObject({ tax: '2.0000', total: '42.0000' });
  });

  it('records a sale or a delivery once when it is sent again with the same key', async () => {
    const s = await setup();
    const [sale, stock] = [crypto.randomUUID(), crypto.randomUUID()];
    const receive = () => s.call('POST', `/products/${s.pomade}/receive`, { qty: 10, unit_cost: '9', paid_from: 'checking', key: stock });
    expect((await receive()).status).toBe(201);
    expect((await receive()).body.error).toBe('this delivery is already recorded');
    const sell = () => s.call('POST', '/sales', { staff_id: s.ana, items: [{ product_id: s.pomade }], method: 'cash', key: sale });
    const first = await sell();
    expect((await sell()).body).toMatchObject({ id: first.body.id, status: 'paid', lines: [{ name: 'Pomade' }] });
    expect(await s.onHand()).toBe(9);
    expect((await s.call('GET', '/sales')).body).toHaveLength(1);
  });

  it('refuses empty, unknown or inactive items', async () => {
    const s = await setup();
    const free = (await s.call('POST', '/services', { name: 'Free', minutes: 5, price: '0' })).body.id;
    expect((await s.call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: free }], method: 'cash' })).body.error).toBe('nothing to charge');
    await s.call('PUT', `/products/${s.pomade}`, { name: 'Pomade', price: '22', active: false });
    expect((await s.call('POST', '/sales', { staff_id: s.ana, items: [{ product_id: s.pomade }], method: 'cash' })).status).toBe(400);
    expect((await s.call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut, product_id: s.pomade }], method: 'cash' })).status).toBe(400);
    expect((await s.call('POST', '/sales', { items: [{ service_id: s.cut }], method: 'cash' })).body.error).toBe('choose a barber');
  });

  it('lets a barber sell only as themselves, and not refund', async () => {
    const s = await setup();
    const email = `ana${Date.now()}@test.dev`;
    await s.call('POST', `/staff/${s.ana}/login`, { email, password: 'ana-password' });
    const login = await app.inject({ method: 'POST', url: '/login', payload: { email, password: 'ana-password' } });
    const ana = caller(app, String(login.headers['set-cookie']).split(';')[0]);
    const sale = await ana('POST', '/sales', { staff_id: s.bo, items: [{ service_id: s.cut }], method: 'cash' });
    expect(sale.body.staff_id).toBe(s.ana);
    expect((await ana('POST', `/sales/${sale.body.id}/refund`)).status).toBe(403);
    await s.call('POST', '/sales', { staff_id: s.bo, items: [{ service_id: s.cut }], method: 'cash' });
    expect((await ana('GET', '/sales')).body.map((x: { staff_id: string }) => x.staff_id)).toEqual([s.ana]);
    expect((await s.call('GET', '/sales')).body).toHaveLength(2);
  });

  it('books a stock count difference as shrinkage at average cost', async () => {
    const s = await setup();
    await s.call('POST', `/products/${s.pomade}/receive`, { qty: 4, unit_cost: '9.5', paid_from: 'cash' });
    expect((await s.call('POST', `/products/${s.pomade}/count`, { counted: 1 })).body).toMatchObject({ on_hand: 1, diff: -3 });
    expect(await s.tb()).toEqual({ '1010': '-38.00', '1200': '9.50', '6400': '28.50' });
    expect((await s.call('POST', `/products/${s.pomade}/count`, { counted: 1 })).body.diff).toBe(0);
  });
});
