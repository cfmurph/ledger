import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

let ips = 0;
async function login(email: string, password: string) {
  const res = await app.inject({ method: 'POST', url: '/login', payload: { email, password }, remoteAddress: `10.2.0.${++ips}` });
  return { status: res.statusCode, body: res.json(), call: caller(app, String(res.headers['set-cookie']).split(';')[0]) };
}

async function shop() {
  const s = await signup(app);
  const owner = caller(app, s.cookie);
  const ana = (await owner('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '45' })).body.id;
  const bo = (await owner('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '900' })).body.id;
  const anaEmail = `ana${Date.now()}${ips}@test.dev`;
  await owner('POST', `/staff/${ana}/login`, { email: anaEmail, password: 'ana-pass-1' });
  return { ...s, owner, ana, bo, anaEmail };
}

describe('security', () => {
  it('slows down password guessing: the 11th try in a minute from one address is refused', async () => {
    const tries = [];
    for (let i = 0; i < 11; i++) tries.push((await app.inject({ method: 'POST', url: '/login', payload: { email: 'nobody@test.dev', password: 'guess' }, remoteAddress: '10.9.9.9' })).statusCode);
    expect(tries.slice(0, 10).every((t) => t === 401)).toBe(true);
    expect(tries[10]).toBe(429);
  });

  it('lets an admin run the shop like the owner, but not change or remove the owner', async () => {
    const s = await shop();
    const email = `admin${Date.now()}@test.dev`;
    expect((await s.owner('POST', '/users', { email, password: 'admin-pass-1' })).body).toMatchObject({ role: 'admin', staff_id: null });
    const admin = await login(email, 'admin-pass-1');
    expect(admin.status).toBe(200);
    expect((await admin.call('GET', '/reports/tax-pack?year=2026')).status).toBe(200); // owner-only before
    const users = (await admin.call('GET', '/users')).body as { id: string; role: string; email: string }[];
    const owner = users.find((u) => u.role === 'owner')!;
    const me = users.find((u) => u.email === email)!;
    expect((await admin.call('PUT', `/users/${owner.id}`, { role: 'admin' })).status).toBe(400);
    expect((await admin.call('DELETE', `/users/${owner.id}`)).status).toBe(400);
    expect((await admin.call('DELETE', `/users/${me.id}`)).status).toBe(400);
    expect((await admin.call('PUT', `/users/${me.id}`, { role: 'barber' })).status).toBe(400); // not linked to a barber

    // Promote Ana to admin and back; then remove her sign-in, which signs her out.
    const ana = users.find((u) => u.email === s.anaEmail)!;
    expect((await admin.call('PUT', `/users/${ana.id}`, { role: 'admin' })).body.role).toBe('admin');
    expect((await admin.call('PUT', `/users/${ana.id}`, { role: 'barber' })).body.role).toBe('barber');
    const anaSession = await login(s.anaEmail, 'ana-pass-1');
    expect((await admin.call('DELETE', `/users/${ana.id}`)).status).toBe(200);
    expect((await anaSession.call('GET', '/me')).status).toBe(401);
  });

  it("keeps a barber to their own data, and to other shops' users not at all", async () => {
    const s = await shop();
    const ana = await login(s.anaEmail, 'ana-pass-1');
    const staff = (await ana.call('GET', '/staff')).body as Record<string, unknown>[];
    expect(staff.find((x) => x.name === 'Ana')).toMatchObject({ commission_pct: '45.00' }); // her own pay
    expect(staff.find((x) => x.name === 'Bo')).not.toHaveProperty('rent_amount'); // not a colleague's
    for (const [method, url] of [['GET', '/users'], ['POST', '/users'], ['GET', '/reports/tax-pack?year=2026'], ['GET', '/payroll/remittance']] as const)
      expect((await ana.call(method, url, method === 'POST' ? { email: 'x@test.dev', password: 'whatever-1' } : undefined)).status).toBe(403);

    // Bo's open card sale can't be charged from Ana's sign-in.
    const cut = (await s.owner('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    const sale = (await s.owner('POST', '/sales', { staff_id: s.bo, items: [{ service_id: cut }], method: 'card' })).body;
    expect((await ana.call('POST', `/sales/${sale.id}/charge`)).status).toBe(404);

    // Another shop's admin can't see or touch this shop's logins.
    const other = caller(app, (await signup(app)).cookie);
    expect(((await other('GET', '/users')).body as unknown[]).length).toBe(1);
    const anaUser = ((await s.owner('GET', '/users')).body as { id: string; email: string }[]).find((u) => u.email === s.anaEmail)!;
    expect((await other('DELETE', `/users/${anaUser.id}`)).status).toBe(404);
  });

  it('signs out a barber who is made inactive, and refuses their sign-in', async () => {
    const s = await shop();
    const ana = await login(s.anaEmail, 'ana-pass-1');
    expect((await ana.call('GET', '/me')).status).toBe(200);
    await s.owner('PUT', `/staff/${s.ana}`, { name: 'Ana', pay_type: 'commission', commission_pct: '45', active: false });
    expect((await ana.call('GET', '/me')).status).toBe(401);
    expect((await login(s.anaEmail, 'ana-pass-1')).body.error).toBe('this sign-in has been turned off; ask the shop owner');
  });

  it("doesn't show the database's own error text", async () => {
    const owner = caller(app, (await signup(app)).cookie);
    await owner('POST', '/accounts', { code: '9100', name: 'Dup', type: 'expense' });
    expect((await owner('POST', '/accounts', { code: '9100', name: 'Dup', type: 'expense' })).body).toEqual({ error: 'that already exists' });
  });
});
