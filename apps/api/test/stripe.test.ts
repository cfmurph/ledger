import { sql } from 'kysely';
import Stripe from 'stripe';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { postPayout } from '../src/stripe.js';
import { caller, signup } from './helpers.js';

process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

let n = 0;
async function send(type: string, object: object, secret = 'whsec_test_secret') {
  const payload = JSON.stringify({ id: `evt_${n++}`, object: 'event', type, data: { object } });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const res = await app.inject({ method: 'POST', url: '/webhooks/stripe', payload, headers: { 'content-type': 'application/json', 'stripe-signature': signature } });
  return res.statusCode;
}

// A shop with one open $95.63 card sale whose PaymentIntent is `pi` (as /sales/:id/charge would leave it).
async function cardSale(pi: string) {
  const s = await signup(app);
  const call = caller(app, s.cookie);
  await call('PUT', '/settings', { name: 'test', timezone: 'America/Chicago', salesTaxRate: '0.0825', gstNumber: '123456789RT0001' });
  const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'hourly' })).body.id;
  const pomade = (await call('POST', '/products', { name: 'Pomade', price: '44' })).body.id;
  const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40', taxable: false })).body.id;
  const sale = (await call('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }, { product_id: pomade }], tip: '8', method: 'card' })).body;
  await sql`update sales set stripe_pi = ${pi} where id = ${sale.id}`.execute(db);
  const tb = async () =>
    Object.fromEntries(
      (await call('GET', '/reports/trial-balance')).body
        .filter((r: { debit: string; credit: string }) => r.debit !== r.credit)
        .map((r: { code: string; debit: string; credit: string }) => [r.code, (Number(r.debit) - Number(r.credit)).toFixed(2)]),
    );
  const status = async () => (await call('GET', `/sales/${sale.id}`)).body.status;
  return { ...s, call, sale, tb, status };
}

describe('Stripe webhooks', () => {
  it('pays a card sale once when the payment succeeds', async () => {
    const pi = `pi_${Date.now()}_a`;
    const s = await cardSale(pi);
    expect(s.sale.total).toBe('95.6300');
    expect(await s.status()).toBe('open');

    expect(await send('payment_intent.succeeded', { id: pi, object: 'payment_intent', amount_received: 9563 })).toBe(200);
    expect(await s.status()).toBe('paid');
    expect(await send('payment_intent.succeeded', { id: pi, object: 'payment_intent', amount_received: 9563 })).toBe(200); // Stripe retries
    expect(await s.tb()).toMatchObject({ '1050': '95.63', '2100': '-3.63', '2200': '-8.00' });
    expect((await s.call('GET', '/entries')).body.filter((e: { source: string }) => e.source === 'shop')).toHaveLength(1);
  });

  it('books a late payment on the day it is paid, even once the day it was rung up is locked', async () => {
    const pi = `pi_${Date.now()}_late`;
    const s = await cardSale(pi);
    const today = (await s.call('GET', '/close')).body.date as string;
    const before = (days: number) => new Date(Date.parse(today) - days * 86400000).toISOString().slice(0, 10);
    await sql`update sales set date = ${before(3)} where id = ${s.sale.id}`.execute(db);
    expect((await s.call('PUT', '/period-lock', { lockedThrough: before(1) })).status).toBe(200);
    expect(await send('payment_intent.succeeded', { id: pi, object: 'payment_intent', amount_received: 9563 })).toBe(200);
    expect((await s.call('GET', `/sales/${s.sale.id}`)).body).toMatchObject({ status: 'paid', date: today });
  });

  it('refuses a bad signature, a wrong amount, and ignores payments that are not ours', async () => {
    const pi = `pi_${Date.now()}_b`;
    const s = await cardSale(pi);
    expect(await send('payment_intent.succeeded', { id: pi, object: 'payment_intent', amount_received: 9563 }, 'whsec_wrong')).toBe(400);
    expect(await send('payment_intent.succeeded', { id: pi, object: 'payment_intent', amount_received: 100 })).toBe(500);
    expect(await s.status()).toBe('open');
    expect(await send('payment_intent.succeeded', { id: 'pi_someone_else', object: 'payment_intent', amount_received: 100 })).toBe(200);
  });

  it('refunds a fully refunded charge, and leaves a partial refund alone', async () => {
    const pi = `pi_${Date.now()}_c`;
    const s = await cardSale(pi);
    await send('payment_intent.succeeded', { id: pi, object: 'payment_intent', amount_received: 9563 });
    expect(await send('charge.refunded', { id: 'ch_1', object: 'charge', payment_intent: pi, amount: 9563, amount_refunded: 1000 })).toBe(200);
    expect(await s.status()).toBe('paid');
    expect(await send('charge.refunded', { id: 'ch_1', object: 'charge', payment_intent: pi, amount: 9563, amount_refunded: 9563 })).toBe(200);
    expect(await s.status()).toBe('refunded');
    expect(await s.tb()).toEqual({});
  });

  it("books a payout into each shop it pays, net of fees, once", async () => {
    const [piA, piB] = [`pi_${Date.now()}_d`, `pi_${Date.now()}_e`];
    const a = await cardSale(piA);
    const b = await cardSale(piB);
    await send('payment_intent.succeeded', { id: piA, object: 'payment_intent', amount_received: 9563 });
    await send('payment_intent.succeeded', { id: piB, object: 'payment_intent', amount_received: 9563 });
    const txns = [
      { pi: piA, amount: 9563, fee: 307 },
      { pi: piB, amount: 9563, fee: 307 },
      { pi: 'pi_not_ours', amount: 500, fee: 30 },
    ];
    const arrival = Math.floor(Date.UTC(2026, 11, 9, 3) / 1000); // Dec 9 03:00 UTC = Dec 8 in Chicago
    expect(await postPayout('po_1', arrival, txns)).toHaveLength(2);
    expect(await postPayout('po_1', arrival, txns)).toHaveLength(0); // repeat: nothing new
    expect(await a.tb()).toMatchObject({ '1000': '92.56', '6100': '3.07' });
    expect((await a.tb())['1050']).toBeUndefined(); // clearing emptied
    const payout = (await a.call('GET', '/entries')).body.find((e: { source: string }) => e.source === 'stripe');
    expect(payout.date).toBe('2026-12-08');
    expect((await b.tb())['1000']).toBe('92.56');
  });
});
