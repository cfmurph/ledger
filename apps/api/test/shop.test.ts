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
    await owner.call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' });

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
