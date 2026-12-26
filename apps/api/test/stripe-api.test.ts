import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { handleEvent } from '../src/stripe.js';
import { caller, signup } from './helpers.js';

// A stand-in for Stripe's API: records what the app asks of it.
const fake = vi.hoisted(() => ({
  paymentIntents: {
    create: vi.fn(async (p: { allowed_payment_method_types?: string[] }) => {
      const id = `pi_${p.allowed_payment_method_types ? 'reader' : 'online'}_${Math.random()}`;
      return { id, client_secret: `${id}_secret`, payment_method_types: p.allowed_payment_method_types ?? ['card'] };
    }),
    retrieve: vi.fn(async (id: string) => ({
      id,
      status: 'requires_payment_method',
      payment_method_types: id.startsWith('pi_reader') ? ['card_present', 'interac_present'] : ['card'],
      latest_charge: { payment_method_details: { type: 'card_present' } },
    })),
    update: vi.fn(async (id: string, p: { amount: number }) => ({ id, client_secret: `${id}_secret`, amount: p.amount })),
    cancel: vi.fn(async (id: string) => ({ id, status: 'canceled' })),
  },
  accounts: {
    create: vi.fn(async (_params: object) => ({ id: `acct_${Math.random()}` })),
    retrieve: vi.fn(async (id: string) => ({ id, charges_enabled: true })),
  },
  accountLinks: { create: vi.fn(async (p: { account: string }) => ({ url: `https://connect.stripe.test/${p.account}` })) },
  customers: { create: vi.fn(async () => ({ id: 'cus_1' })) },
  customerSessions: { create: vi.fn(async () => ({ client_secret: 'cuss_1' })) },
  refunds: { create: vi.fn(async () => ({ id: 're_1' })) },
  terminal: {
    locations: { create: vi.fn(async (_params: object) => ({ id: 'tml_1' })) },
    readers: { create: vi.fn(async () => ({ id: 'tmr_1', label: 'Shop' })), processPaymentIntent: vi.fn(async () => ({})), refundPayment: vi.fn(async () => ({})), retrieve: vi.fn(async (): Promise<object> => ({ action: null })), cancelAction: vi.fn(async () => ({})) },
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

/** Connects the shop's own Stripe account and returns its id. */
async function connectStripe(call: ReturnType<typeof caller>) {
  const { url } = (await call('POST', '/stripe/connect', {})).body;
  expect((await call('GET', '/stripe/status')).body.account).toBe('ready'); // back from Stripe: checked and saved
  return (url as string).split('/').pop()!;
}

async function shopWithCardSale() {
  const s = await signup(app);
  const call = caller(app, s.cookie);
  await call('PUT', '/settings', { name: 'test', timezone: 'America/Edmonton', salesTaxRate: '0' });
  const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'hourly' })).body.id;
  const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
  const sale = (await call('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }], tip: '5', method: 'card' })).body;
  return { call, sale, account: await connectStripe(call) };
}

describe('Stripe API calls', () => {
  it('connects a reader, charges a card sale in Canadian dollars once, and taps a test card', async () => {
    const { call, sale, account } = await shopWithCardSale();
    expect((await call('POST', `/sales/${sale.id}/charge`)).body.error).toBe('connect a card reader in Settings first');

    expect((await call('POST', '/stripe/reader', { registration_code: 'simulated-wpe', line1: '1 Main St', city: 'Calgary', state: 'AB', postal_code: 'T2P 1J9' })).body).toEqual({ reader: 'tmr_1', label: 'Shop' });
    expect(fake.terminal.locations.create.mock.lastCall![0]).toMatchObject({ address: { country: 'CA' } });
    expect((await call('GET', '/stripe/status')).body.reader).toBe('tmr_1');

    const first = (await call('POST', `/sales/${sale.id}/charge`)).body;
    const again = (await call('POST', `/sales/${sale.id}/charge`)).body; // reader timed out; try again
    expect(again.payment_intent).toBe(first.payment_intent);
    expect(fake.paymentIntents.create).toHaveBeenCalledTimes(1);
    expect(fake.paymentIntents.create.mock.lastCall).toMatchObject([{ amount: 4500, currency: 'cad', allowed_payment_method_types: ['card_present', 'interac_present'] }, { idempotencyKey: expect.stringMatching(/^sale:/), stripeAccount: account }]);
    expect(fake.terminal.readers.processPaymentIntent).toHaveBeenCalledTimes(2);

    expect((await call('POST', '/stripe/simulate-tap')).body).toEqual({ tapped: true });
    expect(fake.testHelpers.terminal.readers.presentPaymentMethod).toHaveBeenCalledWith('tmr_1', {}, { stripeAccount: account });
  });

  it('cancels a card sale: clears the reader if it is showing that sale, and stops the payment', async () => {
    const { call, sale, account } = await shopWithCardSale();
    await call('POST', '/stripe/reader', { registration_code: 'x', line1: 'a', city: 'b', postal_code: 'c' });
    const pi = (await call('POST', `/sales/${sale.id}/charge`)).body.payment_intent;
    const showing = (payment_intent: string) => fake.terminal.readers.retrieve.mockResolvedValueOnce({ action: { status: 'in_progress', process_payment_intent: { payment_intent } } });
    showing('pi_of_another_sale');
    fake.paymentIntents.cancel.mockRejectedValueOnce(new Error('already paid'));
    expect((await call('POST', `/sales/${sale.id}/void`)).status).toBe(409);
    expect(fake.terminal.readers.cancelAction).not.toHaveBeenCalled();
    expect((await call('GET', `/sales/${sale.id}`)).body.status).toBe('open');
    showing(pi);
    expect((await call('POST', `/sales/${sale.id}/void`)).body.status).toBe('void');
    expect(fake.terminal.readers.cancelAction).toHaveBeenCalledWith('tmr_1', {}, { stripeAccount: account });
    expect(fake.paymentIntents.cancel).toHaveBeenLastCalledWith(pi, {}, { stripeAccount: account });
    expect((await call('POST', `/sales/${sale.id}/void`)).status).toBe(400);
  });

  it("keeps each shop's payments in its own Stripe account", async () => {
    const a = await shopWithCardSale();
    const b = await shopWithCardSale();
    expect(a.account).not.toBe(b.account);
    const reader = { registration_code: 'x', line1: 'a', city: 'b', postal_code: 'c' };
    await a.call('POST', '/stripe/reader', reader);
    const pi = (await a.call('POST', `/sales/${a.sale.id}/charge`)).body.payment_intent;
    const status = async () => (await a.call('GET', `/sales/${a.sale.id}`)).body.status;
    const paid = (account?: string) => handleEvent({ type: 'payment_intent.succeeded', account, data: { object: { id: pi, amount_received: 4500 } } } as never);
    await paid(b.account); // another shop's account says it was paid
    await paid(); // so does the platform's
    expect(await status()).toBe('open');
    await paid(a.account);
    expect(await status()).toBe('paid');
  });

  it("won't take cards until the owner has connected Stripe and Stripe approves", async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    const reader = { registration_code: 'x', line1: 'a', city: 'b', postal_code: 'c' };
    expect((await call('GET', '/stripe/status')).body.account).toBe('none');
    expect((await call('POST', '/stripe/reader', reader)).body.error).toBe('connect Stripe in Settings first');

    fake.accounts.retrieve.mockImplementationOnce(async (id) => ({ id, charges_enabled: false }));
    const first = (await call('POST', '/stripe/connect', {})).body.url as string;
    expect((await call('GET', '/stripe/status')).body.account).toBe('pending');
    expect((await call('POST', '/stripe/reader', reader)).status).toBe(400);
    expect((await call('POST', '/stripe/connect', {})).body.url).toBe(first); // finishing later: the same account

    const account = first.split('/').pop()!;
    await handleEvent({ type: 'account.updated', account, data: { object: { id: account, charges_enabled: true } } } as never);
    expect((await call('POST', '/stripe/reader', reader)).status).toBe(200);
    await handleEvent({ type: 'account.application.deauthorized', account, data: { object: {} } } as never);
    expect((await call('GET', '/stripe/status')).body).toMatchObject({ account: 'none', reader: null });
  });

  it('lets only the owner choose where the money goes, not an admin', async () => {
    const s = await signup(app);
    const email = `admin${Date.now()}@test.dev`;
    await caller(app, s.cookie)('POST', '/users', { email, password: 'correct horse' });
    const res = await app.inject({ method: 'POST', url: '/login', payload: { email, password: 'correct horse' }, remoteAddress: '10.7.2.1' });
    const admin = caller(app, String(res.headers['set-cookie']).split(';')[0]);
    expect((await admin('POST', '/stripe/connect', {})).status).toBe(403);
  });

  it('refunds a paid card sale at Stripe before the books', async () => {
    const { call, sale, account } = await shopWithCardSale();
    const pi = (await call('POST', '/stripe/reader', { registration_code: 'x', line1: 'a', city: 'b', postal_code: 'c' }), (await call('POST', `/sales/${sale.id}/charge`)).body.payment_intent);
    await handleEvent({ type: 'payment_intent.succeeded', account, data: { object: { id: pi, amount_received: 4500 } } } as never);
    expect((await call('POST', `/sales/${sale.id}/refund`)).status).toBe(200);
    expect(fake.refunds.create).toHaveBeenCalledWith({ payment_intent: pi }, { idempotencyKey: expect.stringMatching(/^refund:/), stripeAccount: account });
    expect((await call('GET', `/sales/${sale.id}`)).body.status).toBe('refunded');
  });

  it('refunds Interac debit on the reader, and in the books once Stripe says it went through', async () => {
    const { call, sale, account } = await shopWithCardSale();
    await call('POST', '/stripe/reader', { registration_code: 'x', line1: 'a', city: 'b', postal_code: 'c' });
    const pi = (await call('POST', `/sales/${sale.id}/charge`)).body.payment_intent;
    await call('POST', '/stripe/simulate-tap', { debit: true });
    expect(fake.testHelpers.terminal.readers.presentPaymentMethod).toHaveBeenLastCalledWith('tmr_1', { type: 'interac_present' }, { stripeAccount: account });
    await handleEvent({ type: 'payment_intent.succeeded', account, data: { object: { id: pi, amount_received: 4500 } } } as never);

    fake.paymentIntents.retrieve.mockImplementationOnce(async (id) => ({ id, status: 'succeeded', payment_method_types: [], latest_charge: { payment_method_details: { type: 'interac_present' } } }));
    const refunds = fake.refunds.create.mock.calls.length;
    expect((await call('POST', `/sales/${sale.id}/refund`)).body.status).toBe('waiting');
    expect(fake.terminal.readers.refundPayment).toHaveBeenCalledWith('tmr_1', { payment_intent: pi }, { stripeAccount: account });
    expect(fake.refunds.create.mock.calls.length).toBe(refunds); // Stripe refuses these through the API
    const status = async () => (await call('GET', `/sales/${sale.id}`)).body.status;
    expect(await status()).toBe('paid'); // the customer hasn't tapped yet

    await handleEvent({ type: 'charge.refunded', account, data: { object: { payment_intent: pi, amount: 4500, amount_refunded: 4500 } } } as never);
    expect(await status()).toBe('refunded');
  });

  it("books a paid-out payout from Stripe's balance transactions", async () => {
    const { call, sale, account } = await shopWithCardSale();
    await call('POST', '/stripe/reader', { registration_code: 'x', line1: 'a', city: 'b', postal_code: 'c' });
    const pi = (await call('POST', `/sales/${sale.id}/charge`)).body.payment_intent;
    await handleEvent({ type: 'payment_intent.succeeded', account, data: { object: { id: pi, amount_received: 4500 } } } as never);
    fake.balanceTransactions.list.mockImplementation(async function* () {
      yield { amount: 4500, fee: 160, source: { object: 'charge', payment_intent: pi } };
      yield { amount: -4340, fee: 0, source: 'po_x' }; // the payout itself: no sale
    });
    await handleEvent({ type: 'payout.paid', account, data: { object: { id: `po_${Math.random()}`, arrival_date: Math.floor(Date.now() / 1000) } } } as never);
    const tb = (await call('GET', '/reports/trial-balance')).body as { code: string; debit: string; credit: string }[];
    expect(tb.find((r) => r.code === '1000')).toMatchObject({ debit: '43.4000' });
    expect(tb.find((r) => r.code === '6100')).toMatchObject({ debit: '1.6000' });
  });

  it('lets a signed-in customer add a tip and pay their bill on their phone', async () => {
    const s = await signup(app);
    const owner = caller(app, s.cookie);
    await owner('PUT', '/settings', { name: 'Phone Pay', timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: '123456789RT0001' });
    const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '09:00', end_time: '17:00' }));
    const ana = (await owner('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '40', hours })).body.id;
    const cut = (await owner('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    const { slug } = (await owner('GET', '/company')).body;
    // The customer signs in (code set directly) and books.
    const email = `pay${Date.now()}@test.dev`;
    await app.inject({ method: 'POST', url: '/customer/code', payload: { email }, remoteAddress: '10.7.0.1' });
    await db.updateTable('customer_codes').set({ code_hash: createHash('sha256').update('424242').digest('hex') }).where('email', '=', email).execute();
    const { token } = (await app.inject({ method: 'POST', url: '/customer/verify', payload: { email, code: '424242' }, remoteAddress: '10.7.0.2' })).json();
    const me = { authorization: `Bearer ${token}` };
    const pay = async (id: string, tip: string) => (await app.inject({ method: 'POST', url: `/customer/sales/${id}/pay`, payload: { tip }, headers: me })).json();
    const day = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const visit = (await app.inject({ method: 'POST', url: `/public/${slug}/appointments`, headers: me, payload: { service_id: cut, staff_id: ana, date: day, time: '10:00', name: 'Jo', phone: '403 555 0101' } })).json();

    const walkIn = (await owner('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }], method: 'card' })).body;
    expect((await owner('POST', `/sales/${walkIn.id}/send-to-phone`)).status).toBe(400); // no account to send to
    const sale = (await owner('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }], method: 'card', appointment_id: visit.id })).body;
    expect((await owner('POST', `/sales/${sale.id}/send-to-phone`)).body).toEqual({ sent: true });
    expect((await pay(sale.id, '5')).error).toBe("this shop can't take payments online yet; pay at the shop");
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_x');
    expect((await pay(walkIn.id, '5')).error).toBe('bill not found');
    expect((await pay(sale.id, '5')).error).toBe("this shop can't take payments online yet; pay at the shop"); // no Stripe account of its own
    const account = await connectStripe(owner);

    expect(await pay(sale.id, '7.5')).toMatchObject({ client_secret: expect.stringMatching(/^pi_online_/), customer: 'cus_1', customer_session: 'cuss_1', stripe_account: account, total: '49.5000' });
    expect(fake.paymentIntents.create.mock.lastCall![0]).toMatchObject({ amount: 4950, currency: 'cad', customer: 'cus_1', setup_future_usage: 'off_session' });
    expect((await pay(sale.id, '10')).total).toBe('52.0000'); // changed their mind: the same payment, new amount
    expect(fake.paymentIntents.update.mock.lastCall).toEqual([expect.stringMatching(/^pi_online_/), { amount: 5200 }, { stripeAccount: account }]);
    for (const made of [fake.customers.create, fake.customerSessions.create]) expect((made.mock.lastCall as unknown[])[1]).toMatchObject({ stripeAccount: account });
    expect((await pay(sale.id, '1.234')).error).toBe('invalid request');
    expect((await owner('POST', `/sales/${sale.id}/charge`)).body.error).toBe('connect a card reader in Settings first');
    await owner('POST', '/stripe/reader', { registration_code: 'x', line1: 'a', city: 'b', postal_code: 'c' });
    expect((await owner('POST', `/sales/${sale.id}/charge`)).body.error).toBe('the customer is paying this on their phone');

    const pi = (await db.selectFrom('sales').select('stripe_pi').where('id', '=', sale.id).executeTakeFirstOrThrow()).stripe_pi!;
    // Paid at Stripe, but its webhook isn't here yet: another try mustn't change what the sale expects to be paid.
    fake.paymentIntents.retrieve.mockImplementationOnce(async (id) => ({ id, status: 'succeeded', payment_method_types: ['card'], latest_charge: { payment_method_details: { type: 'card' } } }));
    expect((await pay(sale.id, '3')).error).toBe('this bill is already paid');
    await handleEvent({ type: 'payment_intent.succeeded', account, data: { object: { id: pi, amount_received: 5200 } } } as never);
    expect((await owner('GET', `/sales/${sale.id}`)).body).toMatchObject({ status: 'paid', tip: '10.0000', total: '52.0000' });
    expect((await pay(sale.id, '5')).error).toBe('this bill is already paid');
    const tb = (await owner('GET', '/reports/trial-balance')).body as { code: string; debit: string; credit: string }[];
    expect(tb.find((r) => r.code === '2200')).toMatchObject({ credit: '10.0000' }); // the tip is the barber's

    // Sent to their phone, then paid in cash instead: the bill on the phone is called off, so they can't pay twice.
    const next = (await app.inject({ method: 'POST', url: `/public/${slug}/appointments`, headers: me, payload: { service_id: cut, staff_id: ana, date: day, time: '11:00', name: 'Jo', phone: '403 555 0101' } })).json();
    const ring = async (method: string) => owner('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }], method, appointment_id: next.id });
    const bill = (await ring('card')).body;
    await pay(bill.id, '0');
    fake.paymentIntents.cancel.mockRejectedValueOnce(new Error('already going through'));
    expect((await ring('cash')).status).toBe(409);
    expect((await ring('cash')).body.status).toBe('paid');
    expect(fake.paymentIntents.cancel).toHaveBeenLastCalledWith(expect.stringMatching(/^pi_online_/), {}, { stripeAccount: account });
    expect((await owner('GET', `/sales/${bill.id}`)).body.status).toBe('void');
    vi.unstubAllEnvs();
  });

  it('prepays a visit in the app, keeps it with its barber, refunds it when cancelled, and takes a tip after the cut', async () => {
    const s = await signup(app);
    const owner = caller(app, s.cookie);
    await owner('PUT', '/settings', { name: 'Prepay', timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: '123456789RT0001' });
    const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '09:00', end_time: '17:00' }));
    const ana = (await owner('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '40', hours })).body.id;
    const bo = (await owner('POST', '/staff', { name: 'Bo', pay_type: 'hourly', hours })).body.id;
    const cut = (await owner('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    const { slug } = (await owner('GET', '/company')).body;
    const account = await connectStripe(owner);
    const email = `prepay${Date.now()}@test.dev`;
    await app.inject({ method: 'POST', url: '/customer/code', payload: { email }, remoteAddress: '10.7.1.1' });
    await db.updateTable('customer_codes').set({ code_hash: createHash('sha256').update('424242').digest('hex') }).where('email', '=', email).execute();
    const { token } = (await app.inject({ method: 'POST', url: '/customer/verify', payload: { email, code: '424242' }, remoteAddress: '10.7.1.2' })).json();
    const as = async (method: 'GET' | 'POST', url: string, payload?: object) =>
      (await app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } })).json();
    const day = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const book = (time: string) => as('POST', `/public/${slug}/appointments`, { service_id: cut, staff_id: ana, date: day, time, name: 'Jo', phone: '403 555 0101' });
    const visit = async (id: string) => ((await as('GET', '/customer/appointments')) as { id: string }[]).find((v) => v.id === id);
    const paid = async (saleId: string, cents: number) => {
      const pi = (await db.selectFrom('sales').select('stripe_pi').where('id', '=', saleId).executeTakeFirstOrThrow()).stripe_pi!;
      await handleEvent({ type: 'payment_intent.succeeded', account, data: { object: { id: pi, amount_received: cents } } } as never);
      return pi;
    };
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
    vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_x');
    try {
      // Pay now: the service and GST, once, however many times they open the payment sheet.
      const first = await book('10:00');
      const start = await as('POST', `/customer/appointments/${first.id}/prepay`);
      expect(start).toMatchObject({ total: '42.0000', client_secret: expect.stringMatching(/^pi_online_/) });
      const creates = fake.paymentIntents.create.mock.calls.length;
      expect((await as('POST', `/customer/appointments/${first.id}/prepay`)).sale_id).toBe(start.sale_id);
      expect(fake.paymentIntents.create.mock.calls.length).toBe(creates);
      await paid(start.sale_id, 4200);
      expect(await visit(first.id)).toMatchObject({ status: 'booked', prepaid: true, prepay_total: '42.0000', billed: false, tip_due: false });
      expect((await as('POST', `/customer/appointments/${first.id}/prepay`)).error).toBe('this visit is already paid');

      // It moves in time but stays with Ana; the shop can't charge it again.
      expect((await as('POST', `/customer/appointments/${first.id}/move`, { date: day, time: '11:00', staff_id: bo })).error).toMatch(/stays with the person you booked/);
      const moved = await as('POST', `/customer/appointments/${first.id}/move`, { date: day, time: '11:00' });
      expect(await visit(moved.id)).toMatchObject({ time: '11:00', prepaid: true });
      expect((await owner('POST', '/sales', { staff_id: ana, items: [{ service_id: cut }], method: 'card', appointment_id: moved.id })).body.error).toMatch(/already prepaid/);
      expect((await owner('GET', `/appointments?date=${day}`)).body.appointments[0]).toMatchObject({ id: moved.id, prepaid: true });
      expect((await owner('POST', `/appointments/${moved.id}/status`, { status: 'cancelled' })).body.error).toMatch(/prepaid/);

      // After the cut: the shop marks it done, and the customer adds a tip, paid on its own.
      expect((await owner('POST', `/appointments/${moved.id}/status`, { status: 'done' })).body).toEqual({ id: moved.id, status: 'done' });
      expect(await visit(moved.id)).toMatchObject({ status: 'done', tip_due: true });
      expect((await as('POST', `/customer/appointments/${moved.id}/tip`, { tip: '0' })).error).toBe('enter a tip');
      const tip = await as('POST', `/customer/appointments/${moved.id}/tip`, { tip: '8' });
      expect(tip.total).toBe('8.0000');
      await paid(tip.sale_id, 800);
      expect(await visit(moved.id)).toMatchObject({ tip_due: false });
      const kinds = ((await as('GET', '/customer/sales')) as { kind: string; status: string }[]).map((x) => `${x.kind}:${x.status}`);
      expect(kinds).toEqual(['tip:paid', 'prepay:paid']);
      const tb = (await owner('GET', '/reports/trial-balance')).body as { code: string; debit: string; credit: string }[];
      expect(tb.find((r) => r.code === '2200')).toMatchObject({ credit: '8.0000' }); // the tip is Ana's

      // Cancelling a paid visit refunds it in full; an unpaid one calls the payment off.
      const second = await book('13:00');
      const pi = await paid((await as('POST', `/customer/appointments/${second.id}/prepay`)).sale_id, 4200);
      expect(await as('POST', `/customer/appointments/${second.id}/cancel`)).toEqual({ cancelled: true, refunded: true });
      expect(fake.refunds.create).toHaveBeenLastCalledWith({ payment_intent: pi }, { idempotencyKey: expect.stringMatching(/^refund:/), stripeAccount: account });
      expect(await visit(second.id)).toMatchObject({ status: 'cancelled', prepaid: false });

      const third = await book('14:00');
      const open = await as('POST', `/customer/appointments/${third.id}/prepay`);
      expect(await as('POST', `/customer/appointments/${third.id}/cancel`)).toEqual({ cancelled: true, refunded: false });
      expect(fake.paymentIntents.cancel).toHaveBeenCalledWith(open.client_secret.replace('_secret', ''), {}, { stripeAccount: account });
      expect((await db.selectFrom('sales').select('status').where('id', '=', open.sale_id).executeTakeFirstOrThrow()).status).toBe('void');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
