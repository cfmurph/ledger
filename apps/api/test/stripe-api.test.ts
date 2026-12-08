import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { handleEvent } from '../src/stripe.js';
import { caller, signup } from './helpers.js';

// A stand-in for Stripe's API: records what the app asks of it.
const fake = vi.hoisted(() => ({
  paymentIntents: { create: vi.fn(async () => ({ id: `pi_fake_${Math.random()}` })) },
  refunds: { create: vi.fn(async () => ({ id: 're_1' })) },
  terminal: {
    locations: { create: vi.fn(async (_params: object) => ({ id: 'tml_1' })) },
    readers: { create: vi.fn(async () => ({ id: 'tmr_1', label: 'Shop' })), processPaymentIntent: vi.fn(async () => ({})) },
  },
  testHelpers: { terminal: { readers: { presentPaymentMethod: vi.fn(async () => ({})) } } },
  balanceTransactions: { list: vi.fn() },
}));
vi.mock('../src/stripe-client.js', async (real) => ({ ...(await real<object>()), stripe: () => fake, testMode: () => true }));

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

async function shopWithCardSale() {
  const s = await signup(app);
  const call = caller(app, s.cookie);
  await call('PUT', '/settings', { name: 'test', timezone: 'America/Edmonton', salesTaxRate: '0' });
  const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'hourly' })).body.id;
  const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
  const sale = (await call('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }], tip: '5', method: 'card' })).body;
  return { call, sale };
}

describe('Stripe API calls', () => {
  it('connects a reader, charges a card sale in Canadian dollars once, and taps a test card', async () => {
    const { call, sale } = await shopWithCardSale();
    expect((await call('POST', `/sales/${sale.id}/charge`)).body.error).toBe('connect a card reader in Settings first');

    expect((await call('POST', '/stripe/reader', { registration_code: 'simulated-wpe', line1: '1 Main St', city: 'Calgary', state: 'AB', postal_code: 'T2P 1J9' })).body).toEqual({ reader: 'tmr_1', label: 'Shop' });
    expect(fake.terminal.locations.create.mock.lastCall![0]).toMatchObject({ address: { country: 'CA' } });
    expect((await call('GET', '/stripe/status')).body.reader).toBe('tmr_1');

    const first = (await call('POST', `/sales/${sale.id}/charge`)).body;
    const again = (await call('POST', `/sales/${sale.id}/charge`)).body; // reader timed out; try again
    expect(again.payment_intent).toBe(first.payment_intent);
    expect(fake.paymentIntents.create).toHaveBeenCalledTimes(1);
    expect(fake.paymentIntents.create.mock.lastCall).toMatchObject([{ amount: 4500, currency: 'cad' }, { idempotencyKey: expect.stringMatching(/^sale:/) }]);
    expect(fake.terminal.readers.processPaymentIntent).toHaveBeenCalledTimes(2);

    expect((await call('POST', '/stripe/simulate-tap')).body).toEqual({ tapped: true });
    expect(fake.testHelpers.terminal.readers.presentPaymentMethod).toHaveBeenCalledWith('tmr_1');
  });

  it('refunds a paid card sale at Stripe before the books', async () => {
    const { call, sale } = await shopWithCardSale();
    const pi = (await call('POST', '/stripe/reader', { registration_code: 'x', line1: 'a', city: 'b', postal_code: 'c' }), (await call('POST', `/sales/${sale.id}/charge`)).body.payment_intent);
    await handleEvent({ type: 'payment_intent.succeeded', data: { object: { id: pi, amount_received: 4500 } } } as never);
    expect((await call('POST', `/sales/${sale.id}/refund`)).status).toBe(200);
    expect(fake.refunds.create).toHaveBeenCalledWith({ payment_intent: pi }, { idempotencyKey: expect.stringMatching(/^refund:/) });
    expect((await call('GET', `/sales/${sale.id}`)).body.status).toBe('refunded');
  });

  it("books a paid-out payout from Stripe's balance transactions", async () => {
    const { call, sale } = await shopWithCardSale();
    await call('POST', '/stripe/reader', { registration_code: 'x', line1: 'a', city: 'b', postal_code: 'c' });
    const pi = (await call('POST', `/sales/${sale.id}/charge`)).body.payment_intent;
    await handleEvent({ type: 'payment_intent.succeeded', data: { object: { id: pi, amount_received: 4500 } } } as never);
    fake.balanceTransactions.list.mockImplementation(async function* () {
      yield { amount: 4500, fee: 160, source: { object: 'charge', payment_intent: pi } };
      yield { amount: -4340, fee: 0, source: 'po_x' }; // the payout itself: no sale
    });
    await handleEvent({ type: 'payout.paid', data: { object: { id: `po_${Math.random()}`, arrival_date: Math.floor(Date.now() / 1000) } } } as never);
    const tb = (await call('GET', '/reports/trial-balance')).body as { code: string; debit: string; credit: string }[];
    expect(tb.find((r) => r.code === '1000')).toMatchObject({ debit: '43.4000' });
    expect(tb.find((r) => r.code === '6100')).toMatchObject({ debit: '1.6000' });
  });
});
