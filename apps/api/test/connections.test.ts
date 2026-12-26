import { sql } from 'kysely';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { sendReminders } from '../src/notify.js';
import { icsFeed } from '../src/shop/ics.js';
import { quickbooksFiles } from '../src/shop/quickbooks.js';
import { toE164 } from '../src/text.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await app.close();
  await db.destroy();
});

const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
async function shop() {
  const s = await signup(app);
  const call = caller(app, s.cookie);
  const settings = (over: object = {}) => call('PUT', '/settings', { name: 'Text Co', timezone: 'America/Edmonton', salesTaxRate: '0', ...over });
  await settings();
  const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '09:00', end_time: '17:00' }));
  const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '40', hours })).body.id;
  const cut = (await call('POST', '/services', { name: 'Cut, wash', minutes: 30, price: '40' })).body.id;
  const book = async (time: string, over: object = {}) =>
    (await call('POST', '/appointments', { service_id: cut, staff_id: ana, date: day(7), time, name: 'Jo Smith', phone: '(403) 555-0101', ...over })).body.id as string;
  return { ...s, call, settings, ana, cut, book };
}

describe('text reminders', () => {
  it('reads phone numbers the way people type them', () => {
    expect(['(403) 555-0101', '1 403 555 0101', '+44 20 7946 0958', '555-0101', '000 000 0000'].map(toE164)).toEqual(['+14035550101', '+14035550101', '+442079460958', undefined, undefined]);
  });

  it('texts only customers who agreed, at shops that turned it on', async () => {
    const s = await shop();
    const texts: URLSearchParams[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => (url.includes('twilio') && texts.push(init.body as URLSearchParams), Response.json({}))));
    const soon = (id: string) => sql`update appointments set starts_at = now() + interval '24 hours', ends_at = now() + interval '25 hours', reminded_at = null where id = ${id}`.execute(db);
    const yes = await s.book('10:00', { text_ok: true });
    const no = await s.book('11:00');
    const remind = async () => (await soon(yes), await soon(no), await sendReminders(app.log), texts.splice(0));

    expect(await remind()).toHaveLength(0); // no Twilio keys
    vi.stubEnv('TWILIO_ACCOUNT_SID', 'AC1');
    vi.stubEnv('TWILIO_AUTH_TOKEN', 'secret');
    vi.stubEnv('TWILIO_FROM', '+15875550100');
    expect(await remind()).toHaveLength(0); // the shop hasn't turned it on
    const { slug } = (await s.call('GET', '/company')).body;
    const offered = async () => (await app.inject({ method: 'GET', url: `/public/${slug}` })).json().shop.texts;
    expect(await offered()).toBe(false);

    expect((await s.settings({ textReminders: true })).body.text_reminders).toBe(true);
    expect(await offered()).toBe(true);
    const sent = await remind();
    expect(sent).toHaveLength(1);
    expect(sent[0].get('To')).toBe('+14035550101');
    expect(sent[0].get('Body')).toMatch(/^Text Co: Cut, wash with Ana.*visits=1 Reply STOP to opt out\.$/s);
  });
});

describe('calendar links', () => {
  it("feeds one person's bookings to their calendar app, without contact details, until replaced", async () => {
    const s = await shop();
    await s.book('10:00');
    const cancelled = await s.book('11:00');
    await s.call('POST', `/appointments/${cancelled}/status`, { status: 'cancelled' });
    const link = async () => new URL((await s.call('POST', `/staff/${s.ana}/calendar`, {})).body.url).pathname.replace('/api', '');
    const first = await link();
    const feed = await app.inject({ method: 'GET', url: first });
    expect(feed.headers['content-type']).toContain('text/calendar');
    expect(feed.body.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(feed.body).toContain('SUMMARY:Cut\\, wash: Jo\r\n');
    expect(feed.body).not.toMatch(/Smith|403/);

    const second = await link();
    expect((await app.inject({ method: 'GET', url: first })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: second })).statusCode).toBe(200);
    expect((await (await shop()).call('POST', `/staff/${s.ana}/calendar`, {})).status).toBe(404); // another shop's staff
  });

  it('folds long lines without splitting letters', () => {
    const ics = icsFeed('é'.repeat(80), []);
    for (const l of ics.split('\r\n')) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
    expect(ics.replaceAll('\r\n ', '')).toContain('é'.repeat(80));
  });
});

describe('QuickBooks export', () => {
  it('writes posted entries in balanced whole cents', () => {
    const files = quickbooksFiles([
      { id: '7', date: '2026-12-26', memo: 'Sale', lines: [{ account: 'Cash', amount: '10.0000', description: null }, { account: 'Stock', amount: '-3.3350', description: 'Pomade' }, { account: 'Other', amount: '-6.6650', description: null }] },
      { id: '8', date: '2026-12-26', memo: null, lines: [{ account: 'A', amount: '0.0010', description: null }, { account: 'B', amount: '-0.0010', description: null }] }, // under a cent: nothing to say
    ]);
    expect(files).toEqual([[['7', '2026-12-26', 'Cash', '10.01', '', 'Sale'], ['7', '2026-12-26', 'Stock', '', '3.34', 'Pomade'], ['7', '2026-12-26', 'Other', '', '6.67', 'Sale']]]);
  });

  it('splits files between entries', () => {
    const e = (id: string) => ({ id, date: '2026-12-26', memo: null, lines: [{ account: 'A', amount: '1', description: null }, { account: 'B', amount: '-1', description: null }] });
    expect(quickbooksFiles([e('1'), e('2'), e('3')], 5).map((f) => f.length)).toEqual([4, 2]);
  });

  it("exports a shop's sales for the dates asked", async () => {
    const s = await shop();
    await s.call('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'cash' });
    const { header, files } = (await s.call('GET', `/export/quickbooks?from=${day(-2)}&to=${day(1)}`)).body;
    expect(header).toHaveLength(6);
    const total = (i: number) => files[0].reduce((t: number, r: string[]) => t + Number(r[i]), 0).toFixed(2);
    expect(total(3)).toBe(total(4));
    expect(files[0].map((r: string[]) => r[2])).toContain('Service income');
    expect((await s.call('GET', `/export/quickbooks?from=${day(-9)}&to=${day(-5)}`)).body.files).toEqual([]);
  });
});
