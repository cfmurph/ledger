import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
const mail: { to: string; subject: string }[] = [];
beforeAll(() => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => (mail.push(JSON.parse(String(init.body))), Response.json({ id: 'email' }))),
  );
});
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await app.close();
  await db.destroy();
});

let ips = 0;
const send = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, headers: Record<string, string> = {}) => {
  const res = await app.inject({ method, url, payload, headers, remoteAddress: `10.5.${Math.floor(ips / 250)}.${(ips++ % 250) + 1}` });
  return { status: res.statusCode, body: res.json(), cookie: String(res.headers['set-cookie'] ?? '').split(';')[0] };
};
const codeFor = async (email: string) => {
  mail.length = 0;
  await send('POST', '/customer/code', { email });
  await vi.waitFor(() => expect(mail.find((m) => m.to === email)).toBeDefined());
  return /(\d{6})/.exec(mail.find((m) => m.to === email)!.subject)![1];
};

/** Signs a customer in with an emailed code, as the phone app does; returns a caller sending their token. */
async function customer(email = `jo${Date.now()}-${ips}@test.dev`) {
  const { token } = (await send('POST', '/customer/verify', { email, code: await codeFor(email) })).body;
  return { email, call: (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => send(method, url, payload, { authorization: `Bearer ${token}` }) };
}

const allWeek = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '09:00', end_time: '17:00' }));
const daysFromNow = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function shop() {
  const s = await signup(app);
  const owner = caller(app, s.cookie);
  await owner('PUT', '/settings', { name: `Shop ${ips}`, timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: '123456789RT0001' });
  const ana = (await owner('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '40', hours: allWeek })).body.id;
  const bo = (await owner('POST', '/staff', { name: 'Bo', pay_type: 'commission', commission_pct: '40', hours: allWeek })).body.id;
  const cut = (await owner('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
  const { slug } = (await owner('GET', '/company')).body;
  return { owner, ana, bo, cut, slug, day: daysFromNow(7) };
}

describe('customer sign-in', () => {
  it('signs in with a one-time emailed code and gives the app a token, never a cookie', async () => {
    const email = `code${Date.now()}@test.dev`;
    expect((await send('POST', '/customer/code', { email: 'nobody@test.dev' })).body).toEqual({ ok: true });
    const code = await codeFor(email);
    const wrong = code === '000000' ? '111111' : '000000';
    expect((await send('POST', '/customer/verify', { email, code: wrong })).body.error).toBe("that code isn't right");
    const ok = await send('POST', '/customer/verify', { email, code });
    expect(ok.body.token).toMatch(/^[\w-]{40,}$/);
    expect(ok.cookie).toBe('');
    expect((await send('POST', '/customer/verify', { email, code })).status).toBe(400); // used up
    const me = await send('GET', '/customer/me', undefined, { authorization: `Bearer ${ok.body.token}` });
    expect(me.body).toMatchObject({ email, name: null });
    expect((await send('GET', '/customer/me')).status).toBe(401);
  });

  it('signs in on the booking page with a cookie scripts cannot read, books and signs out', async () => {
    const s = await shop();
    const email = `web${Date.now()}@test.dev`;
    const res = await app.inject({ method: 'POST', url: '/customer/verify', payload: { email, code: await codeFor(email), web: true }, remoteAddress: '10.9.0.1' });
    expect(res.json()).toEqual({ ok: true }); // the token stays out of the page's reach
    expect(res.headers['set-cookie']).toMatch(/^cid=[\w-]{40,}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+; Secure$/);
    const cookie = String(res.headers['set-cookie']).split(';')[0];

    const visit = { service_id: s.cut, staff_id: s.ana, date: s.day, time: '10:00', name: 'Web Jo', phone: '403 555 0199' };
    expect((await send('POST', `/public/${s.slug}/appointments`, visit)).status).toBe(401);
    expect((await send('POST', `/public/${s.slug}/appointments`, visit, { cookie })).status).toBe(201);
    expect((await send('GET', '/customer/appointments', undefined, { cookie })).body).toEqual([expect.objectContaining({ service: 'Cut', upcoming: true })]);
    expect((await send('GET', '/staff', undefined, { cookie })).status).toBe(401); // a customer isn't staff

    const out = await app.inject({ method: 'POST', url: '/customer/logout', headers: { cookie } });
    expect(out.headers['set-cookie']).toMatch(/^cid=; .*Max-Age=0/);
    expect((await send('GET', '/customer/me', undefined, { cookie })).status).toBe(401);
  });

  it('stops after 5 wrong tries, even with the right code', async () => {
    const email = `tries${Date.now()}@test.dev`;
    const code = await codeFor(email);
    const wrong = code === '000000' ? '111111' : '000000';
    await Promise.all(Array.from({ length: 6 }, () => send('POST', '/customer/verify', { email, code: wrong })));
    expect((await send('POST', '/customer/verify', { email, code })).body.error).toBe('that code has expired or had too many tries; ask for a new one');
  });

  it('sends an email address only 5 codes an hour, wherever they are asked for from', async () => {
    const email = `flood${Date.now()}@test.dev`;
    const ask = async () => (await send('POST', '/customer/code', { email })).status;
    for (let i = 0; i < 5; i++) expect(await ask()).toBe(200);
    expect(await ask()).toBe(429);
    await db.updateTable('customer_codes').set({ window_start: new Date(Date.now() - 61 * 60000) }).where('email', '=', email).execute();
    expect(await ask()).toBe(200);
    expect(await ask()).toBe(200);
  });

  it('expires a code after 10 minutes', async () => {
    const email = `old${Date.now()}@test.dev`;
    const code = await codeFor(email);
    await db
      .updateTable('customer_codes')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .where('email', '=', email)
      .execute();
    expect((await send('POST', '/customer/verify', { email, code })).status).toBe(400);
  });
});

describe('customer visits', () => {
  it('books while signed in (no captcha), fills in their details, and lists the shop and the visit', async () => {
    const s = await shop();
    const c = await customer();
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'secret'); // a signed-in customer skips the robot check
    const booked = await c.call('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: s.day, time: '10:00', name: 'Jo', phone: '403 555 0101' });
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    expect(booked.status).toBe(201);
    expect((await c.call('GET', '/customer/me')).body).toMatchObject({ name: 'Jo', phone: '403 555 0101' });
    expect((await c.call('GET', '/customer/shops')).body).toEqual([{ name: expect.any(String), slug: s.slug }]);
    expect((await c.call('GET', '/customer/appointments')).body).toEqual([
      expect.objectContaining({ id: booked.body.id, slug: s.slug, barber: 'Ana', service: 'Cut', date: s.day, time: '10:00', status: 'booked', upcoming: true }),
    ]);
    const cal = (await s.owner('GET', `/appointments?date=${s.day}`)).body.appointments;
    expect(cal[0]).toMatchObject({ customer_name: 'Jo', email: c.email }); // the shop sees who booked
  });

  it('moves a visit to another time or barber in one step, and cancels', async () => {
    const s = await shop();
    const c = await customer();
    const a = (await c.call('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: s.day, time: '10:00', name: 'Jo', phone: '403 555 0101' })).body;
    const moved = await c.call('POST', `/customer/appointments/${a.id}/move`, { date: s.day, time: '10:15' }); // overlaps its own old time
    expect(moved.body).toMatchObject({ time: '10:15', staff: 'Ana' });
    const other = await c.call('POST', `/customer/appointments/${moved.body.id}/move`, { date: s.day, time: '11:00', staff_id: s.bo });
    expect(other.body.staff).toBe('Bo');
    // A taken time leaves the visit where it was.
    await c.call('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: s.day, time: '14:00', name: 'Jo', phone: '403 555 0101' });
    expect((await c.call('POST', `/customer/appointments/${other.body.id}/move`, { date: s.day, time: '14:00', staff_id: s.ana })).status).toBe(409);
    const list = (await c.call('GET', '/customer/appointments')).body as { id: string; status: string }[];
    expect(list.find((v) => v.id === other.body.id)!.status).toBe('booked');
    expect(list.filter((v) => v.status === 'cancelled')).toHaveLength(2); // the two moved-from times

    expect((await c.call('POST', `/customer/appointments/${other.body.id}/cancel`)).body).toEqual({ cancelled: true, refunded: false });
    expect((await c.call('POST', `/customer/appointments/${other.body.id}/cancel`)).status).toBe(404);
  });

  it('moves a visit once when two moves race', async () => {
    const s = await shop();
    const c = await customer();
    const a = (await c.call('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: s.day, time: '10:00', name: 'Jo', phone: '403 555 0101' })).body;
    const moves = await Promise.all(['12:00', '15:00'].map((time) => c.call('POST', `/customer/appointments/${a.id}/move`, { date: s.day, time })));
    expect(moves.map((m) => m.status).sort()).toEqual([200, 404]);
    expect((await s.owner('GET', `/appointments?date=${s.day}`)).body.appointments).toHaveLength(1);
  });

  it("can't see, move or cancel another customer's visit", async () => {
    const s = await shop();
    const a = await customer();
    const b = await customer();
    const visit = (await a.call('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: s.day, time: '09:00', name: 'A', phone: '403 555 0101' }))
      .body;
    expect((await b.call('GET', '/customer/appointments')).body).toEqual([]);
    expect((await b.call('POST', `/customer/appointments/${visit.id}/cancel`)).status).toBe(404);
    expect((await b.call('POST', `/customer/appointments/${visit.id}/move`, { date: s.day, time: '12:00' })).status).toBe(404);
  });

  it('links bookings made before signing up with the same email, and adds shops by link', async () => {
    const s = await shop();
    const email = `before${Date.now()}@test.dev`;
    await s.owner('POST', '/appointments', { // booked by phone, before they had the app
      service_id: s.cut,
      staff_id: s.ana,
      date: s.day,
      time: '09:30',
      name: 'Early',
      phone: '403 555 0101',
      email: email.toUpperCase(),
    });
    const c = await customer(email);
    expect((await c.call('GET', '/customer/appointments')).body).toHaveLength(1);
    expect((await c.call('GET', '/customer/shops')).body).toHaveLength(1);
    const s2 = await shop();
    expect((await c.call('POST', '/customer/shops', { slug: s2.slug })).status).toBe(201);
    expect((await c.call('POST', '/customer/shops', { slug: 'no-such-shop' })).status).toBe(404);
    expect((await c.call('GET', '/customer/shops')).body).toHaveLength(2);
  });

  it('shows a phone-in right away to a customer who is already signed in', async () => {
    const s = await shop();
    const email = `regular${Date.now()}@test.dev`;
    const c = await customer(email);
    await s.owner('POST', '/appointments', { service_id: s.cut, staff_id: s.ana, date: s.day, time: '10:00', name: 'Reg', phone: '403 555 0101', email });
    expect((await c.call('GET', '/customer/appointments')).body).toHaveLength(1);
    expect((await c.call('GET', '/customer/shops')).body).toHaveLength(1);
  });

  it('deletes the account and signs out, keeping the shop bookings', async () => {
    const s = await shop();
    const c = await customer();
    await c.call('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: s.day, time: '15:00', name: 'Gone', phone: '403 555 0101' });
    expect((await c.call('DELETE', '/customer/me')).body).toEqual({ deleted: true });
    expect((await c.call('GET', '/customer/me')).status).toBe(401);
    expect((await s.owner('GET', `/appointments?date=${s.day}`)).body.appointments[0]).toMatchObject({ customer_name: 'Gone' });
  });
});

describe('customer receipts', () => {
  it("shows the customer their receipt once the shop checks out their booking, and nobody else's", async () => {
    const s = await shop();
    const c = await customer();
    const visit = (await c.call('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: s.day, time: '13:00', name: 'Jo', phone: '403 555 0101' })).body;
    const sale = (await s.owner('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], tip: '6', method: 'cash', appointment_id: visit.id })).body;
    await s.owner('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'cash' }); // a walk-in: not theirs

    expect((await c.call('GET', '/customer/sales')).body).toEqual([expect.objectContaining({ id: sale.id, total: '48.0000', status: 'paid', barber: 'Ana' })]);
    expect((await c.call('GET', `/customer/sales/${sale.id}`)).body).toMatchObject({ subtotal: '40.0000', tax: '2.0000', tip: '6.0000', total: '48.0000', lines: [{ name: 'Cut', qty: 1, amount: '40.0000' }] });
    const other = await customer();
    expect((await other.call('GET', `/customer/sales/${sale.id}`)).status).toBe(404);
    expect((await c.call('GET', '/customer/appointments')).body[0]).toMatchObject({ status: 'done', billed: true });
  });

  it("won't let the customer move or cancel a visit that's been checked out and is waiting for them to pay", async () => {
    const s = await shop();
    const c = await customer();
    const visit = (await c.call('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: s.day, time: '11:00', name: 'Jo', phone: '403 555 0101' })).body;
    expect((await c.call('GET', '/customer/appointments')).body[0]).toMatchObject({ status: 'booked', billed: false });
    await s.owner('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'card', appointment_id: visit.id }); // open: they pay on their phone
    expect((await c.call('GET', '/customer/appointments')).body[0]).toMatchObject({ status: 'booked', billed: true });
    expect((await c.call('POST', `/customer/appointments/${visit.id}/cancel`, {})).status).toBe(404);
    expect((await c.call('POST', `/customer/appointments/${visit.id}/move`, { date: s.day, time: '12:00' })).status).toBe(404);
  });
});
