import Stripe from 'stripe';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { caller, signup } from './helpers.js';

// A stand-in for the platform's Stripe account. subs: each customer's subscriptions, newest first.
const fake = vi.hoisted(() => {
  const subs = new Map<string, { status: string; items: { data: { price: { id: string } }[] } }[]>();
  let n = 0;
  return {
    subs,
    customers: { create: vi.fn(async () => ({ id: `cus_${Date.now()}_${n++}` })) },
    subscriptions: { list: vi.fn(async ({ customer }: { customer: string }) => ({ data: subs.get(customer) ?? [] })) },
    prices: { retrieve: vi.fn(async (id: string) => ({ id, unit_amount: id === 'price_solo' ? 3900 : 7900, currency: 'cad' })) },
    checkout: {
      sessions: {
        list: vi.fn(async (_p: object) => ({ data: [] as { id: string }[] })),
        expire: vi.fn(async (_id: string) => ({})),
        create: vi.fn(async (_p: { customer: string; subscription_data: { trial_end?: number } }) => ({ url: 'https://checkout.stripe.test/1' })),
      },
    },
    billingPortal: { sessions: { create: vi.fn(async (_p: object) => ({ url: 'https://billing.stripe.test/1' })) } },
  };
});
vi.mock('../src/stripe-client.js', async (real) => ({ ...(await real<object>()), stripe: () => fake }));

const on = () => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_PRICE_SOLO', 'price_solo');
  vi.stubEnv('STRIPE_PRICE_SHOP', 'price_shop');
  vi.stubEnv('STRIPE_BILLING_WEBHOOK_SECRET', 'whsec_billing');
};
beforeEach(on);
const app = buildApp();
afterAll(async () => {
  vi.unstubAllEnvs();
  await app.close();
  await db.destroy();
});

const DAY = 86400000;
async function shop() {
  const s = await signup(app);
  const call = caller(app, s.cookie);
  const set = (v: object) => db.updateTable('tenants').set(v).where('id', '=', s.tenantId).execute();
  const customer = async () => (await db.selectFrom('tenants').select('billing_customer_id').where('id', '=', s.tenantId).executeTakeFirstOrThrow()).billing_customer_id!;
  /** Stripe's subscription becomes `status`, and Stripe tells us. */
  const becomes = async (status: string, price = 'price_shop') => {
    const c = await customer();
    fake.subs.set(c, [{ status, items: { data: [{ price: { id: price } }] } }]);
    const payload = JSON.stringify({ id: 'evt', object: 'event', type: 'customer.subscription.updated', data: { object: { customer: c, status: 'whatever this says' } } });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_billing' });
    const res = await app.inject({ method: 'POST', url: '/webhooks/stripe-billing', payload, headers: { 'content-type': 'application/json', 'stripe-signature': signature } });
    expect(res.statusCode).toBe(200);
  };
  const hire = (name: string, over: object = {}) => call('POST', '/staff', { name, pay_type: 'hourly', ...over });
  const billing = async () => (await call('GET', '/billing')).body;
  return { ...s, call, set, customer, becomes, hire, billing };
}

describe('plans', () => {
  it('starts with a free month, and subscribing keeps what is left of it', async () => {
    const s = await shop();
    expect(await s.billing()).toMatchObject({ on: true, state: 'trial', plan: null, subscribed: false, plans: [{ plan: 'solo', amount: '39.00', staff: 1 }, { plan: 'shop', amount: '79.00', staff: 5 }] });
    expect((await s.call('POST', '/billing/portal', {})).body.error).toBe('choose a plan first');

    expect((await s.call('POST', '/billing/checkout', { plan: 'shop' })).body.url).toContain('checkout.stripe.test');
    const sent = fake.checkout.sessions.create.mock.lastCall![0];
    expect(sent).toMatchObject({ mode: 'subscription', line_items: [{ price: 'price_shop', quantity: 1 }] });
    expect(Math.abs(sent.subscription_data.trial_end! * 1000 - (Date.now() + 30 * DAY))).toBeLessThan(60000);

    await s.becomes('trialing');
    expect(await s.billing()).toMatchObject({ state: 'paid', plan: 'shop', subscribed: true });
    expect((await s.call('POST', '/billing/checkout', { plan: 'solo' })).status).toBe(409); // not a second subscription
    expect((await s.call('POST', '/billing/portal', {})).body.url).toContain('billing.stripe.test');
  });

  it("closes other open checkouts, and rounds up a trial that's nearly over", async () => {
    const s = await shop();
    await s.set({ trial_ends_at: new Date(Date.now() + 3600000) });
    fake.checkout.sessions.list.mockResolvedValueOnce({ data: [{ id: 'cs_old' }] });
    await s.call('POST', '/billing/checkout', { plan: 'solo' });
    expect(fake.checkout.sessions.expire).toHaveBeenCalledWith('cs_old');
    expect(fake.checkout.sessions.create.mock.lastCall![0].subscription_data.trial_end! * 1000).toBeGreaterThan(Date.now() + 2 * DAY);
    await s.set({ trial_ends_at: new Date(Date.now() - DAY) });
    await s.call('POST', '/billing/checkout', { plan: 'solo' });
    expect(fake.checkout.sessions.create.mock.lastCall![0].subscription_data.trial_end).toBeUndefined(); // over: charged today
  });

  it('warns for two weeks after a failed payment, then goes read-only until paid', async () => {
    const s = await shop();
    await s.set({ trial_ends_at: new Date(Date.now() - 60 * DAY) });
    await s.call('POST', '/billing/checkout', { plan: 'shop' });
    await s.becomes('active');
    await s.becomes('past_due');
    expect(await s.billing()).toMatchObject({ state: 'grace', subscribed: true });
    expect((await s.hire('Ana')).status).toBe(201); // still working

    await s.becomes('past_due'); // Stripe retries and fails again: the two weeks don't restart
    await s.set({ billing_problem_since: new Date(Date.now() - 15 * DAY) });
    await s.becomes('past_due');
    expect((await s.billing()).state).toBe('read_only');
    expect((await s.hire('Bo')).status).toBe(402);
    expect((await s.call('GET', '/reports/trial-balance')).status).toBe(200); // the books stay readable
    expect((await s.call('POST', '/sales/1/refund')).status).not.toBe(402);
    expect((await s.call('POST', '/billing/portal', {})).status).toBe(200);
    const { slug } = (await s.call('GET', '/company')).body;
    expect((await app.inject({ method: 'GET', url: `/public/${slug}` })).statusCode).toBe(200);

    await s.becomes('active');
    expect((await s.hire('Bo')).status).toBe(201);
  });

  it('holds each plan to its team size', async () => {
    const s = await shop();
    await s.hire('Ana');
    const bo = (await s.hire('Bo')).body; // trials aren't limited
    expect((await s.call('POST', '/billing/checkout', { plan: 'solo' })).body.error).toMatch(/covers 1, and you have 2/);
    await s.call('PUT', `/staff/${bo.id}`, { name: 'Bo', pay_type: 'hourly', active: false });
    await s.call('POST', '/billing/checkout', { plan: 'solo' });
    await s.becomes('active', 'price_solo');
    expect((await s.hire('Cy')).body.error).toMatch(/Solo plan covers one/);
    expect((await s.call('PUT', `/staff/${bo.id}`, { name: 'Bo', pay_type: 'hourly' })).status).toBe(400); // nor by reactivating
    expect((await s.hire('Cy', { active: false })).status).toBe(201);
    await s.becomes('active', 'price_shop'); // switched in Stripe's portal
    expect((await s.call('PUT', `/staff/${bo.id}`, { name: 'Bo', pay_type: 'hourly' })).status).toBe(200);
  });

  it('leaves shops alone when billed by hand, or when plans are not set up', async () => {
    const s = await shop();
    await s.set({ trial_ends_at: new Date(Date.now() - 90 * DAY) });
    expect((await s.hire('Ana')).status).toBe(402);
    await s.set({ billing_exempt: true });
    expect((await s.hire('Ana')).status).toBe(201);
    await s.set({ billing_exempt: false });
    vi.stubEnv('STRIPE_PRICE_SHOP', '');
    expect(await s.billing()).toEqual({ on: false });
    expect((await s.hire('Bo')).status).toBe(201);
  });

  it('lets only the owner pay, and ignores unsigned webhooks', async () => {
    const s = await shop();
    const email = `admin${Date.now()}@test.dev`;
    await s.call('POST', '/users', { email, password: 'correct horse' });
    const res = await app.inject({ method: 'POST', url: '/login', payload: { email, password: 'correct horse' }, remoteAddress: '10.8.0.1' });
    const admin = caller(app, String(res.headers['set-cookie']).split(';')[0]);
    expect((await admin('GET', '/billing')).status).toBe(200);
    expect((await admin('POST', '/billing/checkout', { plan: 'solo' })).status).toBe(403);
    const bad = await app.inject({ method: 'POST', url: '/webhooks/stripe-billing', payload: '{}', headers: { 'content-type': 'application/json', 'stripe-signature': 'x' } });
    expect(bad.statusCode).toBe(400);
  });
});
