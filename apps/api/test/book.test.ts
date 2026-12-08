import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

let customers = 0;
const pub = async (method: 'GET' | 'POST', url: string, payload?: object) => {
  const res = await app.inject({ method, url, payload, remoteAddress: `10.1.0.${(customers++ % 250) + 1}` }); // a different customer each time
  return { status: res.statusCode, body: res.json() };
};
const allWeek = (start: string, end: string) => [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: start, end_time: end }));
const daysFromNow = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function setup(timezone = 'America/Chicago') {
  const s = await signup(app);
  const call = caller(app, s.cookie);
  await call('PUT', '/settings', { name: 'Fade Co', timezone, salesTaxRate: '0' });
  const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '40', hours: allWeek('09:00', '12:00') })).body.id;
  const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
  const { slug } = (await call('GET', '/company')).body;
  const day = daysFromNow(7);
  // Staff book phone-ins; customers book in the app (customers.test.ts).
  const book = (time: string, staff_id = ana) => call('POST', '/appointments', { service_id: cut, staff_id, date: day, time, name: 'Jo', phone: '555 123 4567' });
  const times = async (staff?: string) => (await pub('GET', `/public/${slug}/slots?service=${cut}&date=${day}${staff ? `&staff=${staff}` : ''}`)).body;
  return { call, ana, cut, slug, day, book, times };
}

describe('booking', () => {
  it('lists the shop, offers free times, and books one exactly once', async () => {
    const s = await setup();
    const info = (await pub('GET', `/public/${s.slug}`)).body;
    expect(info).toMatchObject({ shop: { name: 'Fade Co' }, services: [{ name: 'Cut', minutes: 30, price: '40.0000' }], staff: [{ name: 'Ana' }] });
    expect((await s.times(s.ana)).map((t: { time: string }) => t.time)).toEqual(['09:00', '09:15', '09:30', '09:45', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30']);

    const ok = await s.book('09:30');
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ staff: 'Ana', service: 'Cut', time: '09:30' });
    expect((await s.book('09:30')).status).toBe(409);
    expect((await s.book('09:15')).status).toBe(409); // would run into 09:30
    expect((await s.book('09:10')).status).toBe(409); // not on the 15-minute grid
    expect((await s.book('11:45')).status).toBe(409); // runs past closing
    expect((await s.times(s.ana)).map((t: { time: string }) => t.time)).toEqual(['09:00', '10:00', '10:15', '10:30', '10:45', '11:00', '11:15', '11:30']);

    // Two customers racing for the same time: one gets it.
    const race = await Promise.all([s.book('11:00'), s.book('11:00')]);
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("won't take a booking from someone signed out, and barbers book only themselves", async () => {
    const s = await setup();
    const guest = await pub('POST', `/public/${s.slug}/appointments`, { service_id: s.cut, staff_id: s.ana, date: s.day, time: '09:00', name: 'Jo', phone: '555 123 4567' });
    expect(guest).toMatchObject({ status: 401, body: { error: 'please sign in to book' } });

    const bo = (await s.call('POST', '/staff', { name: 'Bo', pay_type: 'hourly', hours: allWeek('09:00', '12:00') })).body.id;
    const email = `bo${Date.now()}@test.dev`;
    await s.call('POST', `/staff/${bo}/login`, { email, password: 'bo-password' });
    const login = await app.inject({ method: 'POST', url: '/login', payload: { email, password: 'bo-password' } });
    const asBo = caller(app, String(login.headers['set-cookie']).split(';')[0]);
    const booking = (staff_id: string) => asBo('POST', '/appointments', { service_id: s.cut, staff_id, date: s.day, time: '09:00', name: 'Jo', phone: '555 123 4567' });
    expect((await booking(s.ana)).status).toBe(403);
    expect((await booking(bo)).body).toMatchObject({ staff: 'Bo', time: '09:00' });
  });

  it("stores the shop's local time as the right instant", async () => {
    const s = await setup('Asia/Kolkata'); // UTC+05:30
    const { body } = await s.book('09:00');
    const { rows } = await sql<{ utc: string }>`select to_char(starts_at at time zone 'UTC', 'HH24:MI') as utc from appointments where id = ${body.id}`.execute(db);
    expect(rows[0].utc).toBe('03:30');
    expect((await s.call('GET', `/appointments?date=${s.day}`)).body.appointments).toMatchObject([{ start: '09:00', end: '09:30', service: 'Cut', customer_name: 'Jo' }]);
  });

  it('gives "anyone" the first free barber, and frees a time when cancelled', async () => {
    const s = await setup();
    const bo = (await s.call('POST', '/staff', { name: 'Bo', pay_type: 'hourly', hours: allWeek('09:00', '10:00') })).body.id;
    const first = await s.book('09:00');
    expect((await s.times()).slice(0, 2)).toEqual([{ time: '09:00', staff_id: bo }, { time: '09:15', staff_id: bo }]);

    expect((await s.call('POST', `/appointments/${first.body.id}/status`, { status: 'cancelled' })).body.status).toBe('cancelled');
    expect((await s.times(s.ana))[0].time).toBe('09:00');
  });

  it('refuses past or far-off days, unknown shops and bad phone numbers', async () => {
    const s = await setup();
    expect((await pub('GET', `/public/${s.slug}/slots?service=${s.cut}&date=${daysFromNow(-2)}`)).status).toBe(400);
    expect((await pub('GET', `/public/${s.slug}/slots?service=${s.cut}&date=${daysFromNow(90)}`)).status).toBe(400);
    expect((await pub('GET', '/public/no-such-shop')).status).toBe(404);
    const bad = await s.call('POST', '/appointments', { service_id: s.cut, staff_id: s.ana, date: s.day, time: '09:00', name: 'Jo', phone: 'call me' });
    expect(bad.status).toBe(400);
  });

  it('checks a booking out into a sale and keeps the time taken', async () => {
    const s = await setup();
    const appt = (await s.book('10:00')).body;
    const sale = await s.call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'cash', appointment_id: appt.id });
    expect(sale.body).toMatchObject({ status: 'paid', appointment_id: appt.id });
    const [row] = (await s.call('GET', `/appointments?date=${s.day}`)).body.appointments;
    expect(row).toMatchObject({ status: 'done', sale_id: sale.body.id });
    expect((await s.book('10:00')).status).toBe(409);
    // Checked out once only, and a finished booking can't be marked a no-show.
    expect((await s.call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'cash', appointment_id: appt.id })).status).toBe(400);
    expect((await s.call('POST', `/appointments/${appt.id}/status`, { status: 'no_show' })).status).toBe(404);

    const other = (await s.book('11:00')).body;
    expect((await s.call('POST', `/appointments/${other.id}/status`, { status: 'no_show' })).body.status).toBe('no_show');
  });
});
