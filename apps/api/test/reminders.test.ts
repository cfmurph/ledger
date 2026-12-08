import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { sendReminders } from '../src/notify.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await app.close();
  await db.destroy();
});

const emails: { to: string; subject: string }[] = [];
const pushes: { to: string; body: string }[][] = [];
vi.stubEnv('RESEND_API_KEY', 'test-key');
vi.stubGlobal(
  'fetch',
  vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (!url.startsWith('https://exp.host/')) return (emails.push(body), Response.json({ id: 'email' }));
    pushes.push(body);
    return Response.json({ data: body.map((m: { to: string }) => (m.to.includes('gone') ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' })) });
  }),
);

/** Signs in a customer from the phone app; returns their Bearer header. */
async function appCustomer(email: string) {
  await app.inject({ method: 'POST', url: '/customer/code', payload: { email }, remoteAddress: '10.6.0.1' });
  await db.updateTable('customer_codes').set({ code_hash: createHash('sha256').update('424242').digest('hex') }).where('email', '=', email).execute();
  const { token } = (await app.inject({ method: 'POST', url: '/customer/verify', payload: { email, code: '424242', app: true }, remoteAddress: '10.6.0.2' })).json();
  return { authorization: `Bearer ${token}` };
}

describe('reminders', () => {
  it('reminds a visit tomorrow once, by email and on every phone, and forgets uninstalled apps', async () => {
    const s = await signup(app);
    const owner = caller(app, s.cookie);
    await owner('PUT', '/settings', { name: 'Remind Co', timezone: 'America/Edmonton', salesTaxRate: '0' });
    const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '09:00', end_time: '17:00' }));
    const ana = (await owner('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '40', hours })).body.id;
    const cut = (await owner('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    const { slug } = (await owner('GET', '/company')).body;
    const email = `remind${Date.now()}@test.dev`;
    const auth = await appCustomer(email);
    for (const token of ['ExponentPushToken[phone-1]', 'ExponentPushToken[gone-2]'])
      expect((await app.inject({ method: 'POST', url: '/customer/push-token', payload: { token, platform: 'ios' }, headers: auth })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/customer/push-token', payload: { token: 'not-a-token', platform: 'ios' }, headers: auth })).statusCode).toBe(400);

    const day = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const visit = (await app.inject({ method: 'POST', url: `/public/${slug}/appointments`, headers: auth, payload: { service_id: cut, staff_id: ana, date: day, time: '10:00', name: 'Jo', phone: '403 555 0101' } })).json();
    await sql`update appointments set starts_at = now() + interval '24 hours', ends_at = now() + interval '24 hours 30 minutes' where id = ${visit.id}`.execute(db);

    emails.length = pushes.length = 0;
    const [a, b] = await Promise.all([sendReminders(app.log), sendReminders(app.log)]); // two processes at once
    expect(a + b).toBe(1);
    expect(emails.filter((m) => m.to === email)).toEqual([expect.objectContaining({ subject: 'Reminder: Cut tomorrow at Remind Co' })]);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].map((m) => m.to)).toEqual(['ExponentPushToken[phone-1]', 'ExponentPushToken[gone-2]']);
    expect(pushes[0][0].body).toMatch(/^Cut with Ana at Remind Co, \w+, \w+ \d+ at \d\d:\d\d\.$/);
    expect((await db.selectFrom('push_tokens').select('token').where('token', 'like', '%-2]').execute()).length).toBe(0);
    expect(await sendReminders(app.log)).toBe(0); // already reminded

    // Signing out on the phone stops its pushes.
    await app.inject({ method: 'POST', url: '/customer/logout', headers: auth });
    expect(await db.selectFrom('push_tokens').select('token').where('token', '=', 'ExponentPushToken[phone-1]').executeTakeFirst()).toBeUndefined();
  });
});
