import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { releaseOverdue } from '../src/deposits.js';
import { keptDeposit, saleEntry } from '../src/shop/post.js';
import { handleEvent } from '../src/stripe.js';
import { caller, signup } from './helpers.js';

let n = 0;
const fake = vi.hoisted(() => ({
  paymentIntents: { create: vi.fn(), retrieve: vi.fn(), update: vi.fn(async (id: string) => ({ id, client_secret: `${id}_secret` })), cancel: vi.fn() },
  customers: { create: vi.fn(async () => ({ id: 'cus_1' })) },
  customerSessions: { create: vi.fn(async () => ({ client_secret: 'cuss_1' })) },
  refunds: { create: vi.fn(async () => ({ id: 're_1' })) },
}));
vi.mock('../src/stripe-client.js', async (real) => ({ ...(await real<object>()), stripe: () => fake, testMode: () => true }));

const app = buildApp();
beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_x');
  vi.stubEnv('STRIPE_PUBLISHABLE_KEY', 'pk_test_x');
  fake.paymentIntents.create.mockReset().mockImplementation(async () => {
    const id = `pi_dep_${Date.now()}_${n++}`;
    return { id, client_secret: `${id}_secret` };
  });
  fake.paymentIntents.retrieve.mockReset().mockImplementation(async (id: string) => ({ id, status: 'requires_payment_method', payment_method_types: ['card'], latest_charge: { payment_method_details: { type: 'card' } } }));
  fake.paymentIntents.cancel.mockReset().mockImplementation(async (id: string) => ({ id }));
  fake.refunds.create.mockClear();
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await app.close();
  await db.destroy();
});

describe('deposit sums', () => {
  it('finds the GST inside a kept deposit', () => {
    const show = (total: string, rate: string) => Object.values(keptDeposit(total, rate)).map((u) => Number(u) / 10000);
    expect(show('20', '0.05000')).toEqual([19.05, 0.95]);
    expect(show('105', '0.05')).toEqual([100, 5]);
    expect(show('20', '0')).toEqual([20, 0]);
  });

  it('puts a deposit toward a bill without changing the income, GST or commission', () => {
    const entry = saleEntry({ subtotal: '40', tax: '2', tip: '5', total: '47', deposit: '20' }, [{ kind: 'service', amount: '40', taxable: true, qty: 1 }], { pay_type: 'commission', commission_pct: '50', name: 'Ana' }, 'cash');
    const by = Object.fromEntries(entry.map((l) => [l.account, l.amount]));
    expect(by).toMatchObject({ cash: '27.0000', deposits: '20.0000', services: '-40.0000', salesTax: '-2.0000', tips: '-5.0000', commission: '20.0000' });
    expect(entry.reduce((t, l) => t + Number(l.amount), 0)).toBe(0);
  });
});

/** A shop that asks $20 to book a $40 cut, with Ana (commission) and Bo (rents a chair), and a signed-in customer. */
async function shop(cancelHours = 24) {
  const s = await signup(app);
  const owner = caller(app, s.cookie);
  const account = `acct_${s.tenantId}`;
  await db.updateTable('tenants').set({ stripe_account_id: account, stripe_ready: true }).where('id', '=', s.tenantId).execute();
  await owner('PUT', '/settings', { name: 'Dep', timezone: 'America/Edmonton', salesTaxRate: '0.05', gstNumber: '123456789RT0001', cancelHours });
  const hours = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, start_time: '09:00', end_time: '17:00' }));
  const ana = (await owner('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '50', hours })).body.id;
  const bo = (await owner('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '800', hours })).body.id;
  const cut = (await owner('POST', '/services', { name: 'Cut', minutes: 30, price: '40', deposit: '20' })).body.id;
  const { slug } = (await owner('GET', '/company')).body;
  const remoteAddress = `10.8.${Math.floor(n / 200)}.${(n++ % 200) + 1}`;
  const email = `dep${Date.now()}-${n}@test.dev`;
  await app.inject({ method: 'POST', url: '/customer/code', payload: { email }, remoteAddress });
  await db.updateTable('customer_codes').set({ code_hash: createHash('sha256').update('424242').digest('hex') }).where('email', '=', email).execute();
  const { token } = (await app.inject({ method: 'POST', url: '/customer/verify', payload: { email, code: '424242' }, remoteAddress })).json();
  const as = async (method: 'GET' | 'POST', url: string, payload?: object) => (await app.inject({ method, url, payload, remoteAddress, headers: { authorization: `Bearer ${token}` } })).json();
  const day = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const book = (time: string, staff_id = ana) => as('POST', `/public/${slug}/appointments`, { service_id: cut, staff_id, date: day, time, name: 'Jo', phone: '403 555 0101' });
  const visit = async (id: string) => ((await as('GET', '/customer/appointments')) as { id: string }[]).find((v) => v.id === id);
  const paid = async (saleId: string, cents: number) => {
    const pi = (await db.selectFrom('sales').select('stripe_pi').where('id', '=', saleId).executeTakeFirstOrThrow()).stripe_pi!;
    await handleEvent({ type: 'payment_intent.succeeded', account, data: { object: { id: pi, amount_received: cents } } } as never);
    return pi;
  };
  /** Books a time and pays its deposit. */
  const bookAndPay = async (time: string, staff_id = ana) => {
    const b = await book(time, staff_id);
    const p = await as('POST', `/customer/appointments/${b.id}/deposit`);
    return { id: b.id as string, sale: p.sale_id as string, pi: await paid(p.sale_id, 2000) };
  };
  const balance = async (code: string) => {
    const r = ((await owner('GET', '/reports/trial-balance')).body as { code: string; debit: string; credit: string }[]).find((x) => x.code === code);
    return r ? Number(r.debit) - Number(r.credit) : 0;
  };
  const free = async (time: string) => ((await as('GET', `/public/${slug}/slots?service=${cut}&staff=${ana}&date=${day}`)) as { time: string }[]).some((x) => x.time === time);
  return { ...s, owner, account, ana, bo, cut, slug, as, day, book, bookAndPay, visit, paid, balance, free };
}

describe('deposits', () => {
  it('holds the time until it is paid, then takes it off the bill, and refunds both together', async () => {
    const s = await shop();
    expect((await s.as('GET', `/public/${s.slug}`)).services[0].deposit).toBe('20.0000');
    const b = await s.book('10:00');
    expect(b.deposit).toEqual({ amount: '20.0000', minutes: 30, cancel_hours: 24, refundable: true });
    expect(await s.free('10:00')).toBe(false);
    expect(await s.visit(b.id)).toMatchObject({ status: 'booked', deposit_status: 'due' });
    expect((await s.as('POST', `/customer/appointments/${b.id}/prepay`)).error).toBe('this visit needs its deposit first');
    expect((await s.as('POST', `/customer/appointments/${b.id}/move`, { date: s.day, time: '11:00' })).error).toMatch(/^pay the deposit first/);

    const start = await s.as('POST', `/customer/appointments/${b.id}/deposit`);
    expect(start.total).toBe('20.0000');
    expect((await s.as('POST', `/customer/appointments/${b.id}/deposit`)).sale_id).toBe(start.sale_id); // opened twice, one payment
    const depositPi = await s.paid(start.sale_id, 2000);
    await s.paid(start.sale_id, 2000); // Stripe says so twice
    expect(await s.visit(b.id)).toMatchObject({ deposit_status: 'paid', refundable: true });
    expect([await s.balance('2350'), await s.balance('1050'), await s.balance('4000'), await s.balance('2100')]).toEqual([-20, 20, 0, 0]); // not income, no GST yet
    expect((await s.owner('GET', '/books')).body.owes.deposits).toBe('20.0000');
    expect((await s.as('POST', `/customer/appointments/${b.id}/deposit`)).error).toMatch(/no deposit to pay/);
    expect((await s.as('POST', `/customer/appointments/${b.id}/prepay`)).error).toMatch(/pay the rest at the shop/);

    // Moving it keeps the deposit, even with someone else.
    const moved = await s.as('POST', `/customer/appointments/${b.id}/move`, { date: s.day, time: '11:00', staff_id: s.bo });
    expect(await s.visit(moved.id)).toMatchObject({ deposit_status: 'paid', deposit: '20.0000', cancel_hours: 24 });
    const back = await s.as('POST', `/customer/appointments/${moved.id}/move`, { date: s.day, time: '10:00', staff_id: s.ana });
    expect((await s.owner('GET', `/appointments?date=${s.day}`)).body.appointments).toMatchObject([{ id: back.id, deposit_status: 'paid', deposit_sale_id: start.sale_id }]);

    // $40 + $2 GST + $5 tip, less the $20.
    const sale = (await s.owner('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], tip: '5', method: 'cash', appointment_id: back.id })).body;
    expect(sale).toMatchObject({ total: '47.0000', deposit: '20.0000', status: 'paid' });
    expect([await s.balance('2350'), await s.balance('1010'), await s.balance('4000'), await s.balance('2100')]).toEqual([0, 27, -40, -2]);
    const took = (await s.owner('GET', `/barbers/statement?from=${sale.date}&to=${sale.date}`)).body.find((r: { name: string }) => r.name === 'Ana');
    expect(JSON.stringify(took)).toContain('27.0000'); // in cash: the deposit isn't counted twice
    expect((await s.owner('POST', `/sales/${start.sale_id}/refund`)).body.error).toBe(`this deposit went toward sale #${sale.id}; refund that sale instead`);
    expect((await s.owner('POST', `/entries/${sale.entry_id}/reverse`, { date: sale.date })).body.error).toMatch(/refund it in Checkout/);

    expect((await s.owner('POST', `/sales/${sale.id}/refund`)).body.status).toBe('refunded');
    expect(fake.refunds.create).toHaveBeenCalledExactlyOnceWith({ payment_intent: depositPi }, { idempotencyKey: `refund:${s.tenantId}:${start.sale_id}`, stripeAccount: s.account });
    for (const code of ['2350', '1010', '1050', '4000', '2100', '2200', '2300']) expect(await s.balance(code), code).toBe(0);
  });

  it('charges only what is left on the card, and nothing when the deposit covers it', async () => {
    const s = await shop();
    const a = await s.bookAndPay('10:00');
    const bill = (await s.owner('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'card', appointment_id: a.id })).body;
    expect(await s.as('POST', `/customer/sales/${bill.id}/pay`, { tip: '3' })).toMatchObject({ total: '25.0000' });
    expect(fake.paymentIntents.create.mock.lastCall![0]).toMatchObject({ amount: 2500 });
    await expect(s.paid(bill.id, 4500)).rejects.toThrow(/expected 25/);
    await s.paid(bill.id, 2500);
    expect(await s.balance('2350')).toBe(0);
    expect(await s.as('GET', `/customer/sales/${bill.id}`)).toMatchObject({ total: '45.0000', deposit: '20.0000', status: 'paid' });

    // Full price as the deposit, and no GST: nothing left to pay.
    await s.owner('PUT', `/services/${s.cut}`, { name: 'Cut', minutes: 30, price: '20', deposit: '20', taxable: false });
    const b = await s.bookAndPay('11:00');
    expect((await s.owner('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'card', appointment_id: b.id })).body).toMatchObject({ status: 'paid', total: '20.0000', deposit: '20.0000' });
    await s.owner('PUT', `/services/${s.cut}`, { name: 'Cut', minutes: 30, price: '15', deposit: '', taxable: false });
    await s.owner('PUT', `/services/${s.cut}`, { name: 'Cut', minutes: 30, price: '20', deposit: '20', taxable: false });
    const c = await s.bookAndPay('12:00');
    await s.owner('PUT', `/services/${s.cut}`, { name: 'Cut', minutes: 30, price: '15', deposit: '0', taxable: false });
    expect((await s.owner('POST', '/sales', { staff_id: s.ana, items: [{ service_id: s.cut }], method: 'cash', appointment_id: c.id })).body.error).toMatch(/less than the \$20\.00 deposit/);
  });

  it('keeps it for a no-show with the GST inside, undoes that, and can still give it back', async () => {
    const s = await shop();
    const a = await s.bookAndPay('10:00');
    const status = (st: string, id = a.id) => s.owner('POST', `/appointments/${id}/status`, { status: st });
    await status('no_show');
    expect([await s.balance('2350'), await s.balance('4300'), await s.balance('2100')]).toEqual([0, -19.05, -0.95]);
    expect(await s.visit(a.id)).toMatchObject({ status: 'no_show', deposit_status: 'kept' });
    expect(await s.as('GET', '/customer/sales')).toMatchObject([{ kind: 'deposit', kept: true, tax: '0.9500', total: '20.0000' }]);
    const kept = (await db.selectFrom('sales').select('kept_entry_id').where('id', '=', a.sale).executeTakeFirstOrThrow()).kept_entry_id;
    expect((await s.owner('POST', `/entries/${kept}/reverse`, { date: s.day })).status).toBe(400);
    await status('no_show'); // twice
    expect(await s.balance('4300')).toBe(-19.05);
    await status('booked');
    expect([await s.balance('2350'), await s.balance('4300'), await s.balance('2100')]).toEqual([-20, 0, 0]);
    await status('no_show');
    expect((await s.owner('POST', `/sales/${a.sale}/refund`)).body.status).toBe('refunded');
    expect([await s.balance('2350'), await s.balance('4300'), await s.balance('2100'), await s.balance('1050')]).toEqual([0, 0, 0, 0]);

    // A chair renter's no-show is their money, not the shop's income, and counts toward their EI.
    const b = await s.bookAndPay('11:00', s.bo);
    await status('no_show', b.id);
    expect([await s.balance('4300'), await s.balance('2300')]).toEqual([0, -19.05]);
    const today = (await s.owner('GET', '/close')).body.date as string;
    const sat = new Date(Date.parse(today) + (6 - new Date(today).getUTCDay()) * 86400000).toISOString().slice(0, 7);
    const ei = (await s.owner('GET', `/renter-ei?month=${sat}`)).body.renters[0];
    expect(ei).toMatchObject({ name: 'Bo', gross: '19.0500' });
    expect(ei.days.every((d: number) => d === 0)).toBe(true); // paying a deposit isn't a day worked
  });

  it('refunds a cancellation in time, keeps a late one only once they agree, and always refunds one the shop makes', async () => {
    const s = await shop();
    const early = await s.bookAndPay('10:00');
    expect(await s.as('POST', `/customer/appointments/${early.id}/cancel`)).toEqual({ cancelled: true, refunded: true });
    expect([await s.balance('2350'), await s.balance('1050')]).toEqual([0, 0]);
    expect(await s.free('10:00')).toBe(true);

    // Two weeks' notice, for a visit a week away.
    const agreed = await s.bookAndPay('13:00'); // booked on the 24-hour terms, which stand
    await s.owner('PUT', '/settings', { name: 'Dep', timezone: 'America/Edmonton', salesTaxRate: '0.05', cancelHours: 336 });
    expect(await s.visit(agreed.id)).toMatchObject({ refundable: true });
    const late = await s.bookAndPay('10:00');
    expect((await s.as('POST', `/customer/appointments/${late.id}/move`, { date: s.day, time: '15:00' })).error).toMatch(/call the shop to move it/);
    expect((await s.as('POST', `/customer/appointments/${late.id}/cancel`)).error).toMatch(/less than 336 hours/);
    expect(await s.visit(late.id)).toMatchObject({ status: 'booked' });
    expect(await s.as('POST', `/customer/appointments/${late.id}/cancel`, { keep: true })).toEqual({ cancelled: true, refunded: false, kept: true });
    expect(await s.balance('4300')).toBe(-19.05);

    const ours = await s.bookAndPay('14:00');
    const refunds = fake.refunds.create.mock.calls.length;
    expect((await s.owner('POST', `/appointments/${ours.id}/status`, { status: 'cancelled' })).body.status).toBe('cancelled');
    expect(fake.refunds.create.mock.calls.length).toBe(refunds + 1);
    expect(await s.balance('2350')).toBe(-20); // the one still booked
    expect((await s.owner('POST', `/appointments/999999/status`, { status: 'cancelled' })).status).toBe(404);
  });

  it('lets go of a time nobody paid for, but never one being paid', async () => {
    const s = await shop();
    const overdue = (id: string) => db.updateTable('appointments').set({ hold_until: new Date(Date.now() - 1000) }).where('id', '=', id).execute();
    const a = await s.book('10:00');
    const start = await s.as('POST', `/customer/appointments/${a.id}/deposit`);
    await overdue(a.id);
    expect((await s.as('POST', `/customer/appointments/${a.id}/deposit`)).error).toMatch(/run out/);
    // Their bank is answering: Stripe won't call it off, so the time stays theirs, and is once it's paid.
    fake.paymentIntents.cancel.mockRejectedValueOnce(new Error('processing'));
    await releaseOverdue(app.log);
    expect(await s.free('10:00')).toBe(false);
    await s.paid(start.sale_id, 2000);
    await releaseOverdue(app.log);
    expect(await s.visit(a.id)).toMatchObject({ status: 'booked', deposit_status: 'paid' });

    const b = await s.book('11:00');
    const pay = await s.as('POST', `/customer/appointments/${b.id}/deposit`);
    await overdue(b.id);
    await releaseOverdue(app.log);
    expect(fake.paymentIntents.cancel).toHaveBeenLastCalledWith(pay.client_secret.replace('_secret', ''), {}, { stripeAccount: s.account });
    expect(await s.free('11:00')).toBe(true);

    // Booking another time drops the one they hadn't paid for; cancelling drops it too.
    await s.book('12:00');
    const c = await s.book('13:00');
    expect([await s.free('12:00'), await s.free('13:00')]).toEqual([true, false]);
    expect(await s.as('POST', `/customer/appointments/${c.id}/cancel`)).toEqual({ cancelled: true, refunded: false });
    expect(await s.free('13:00')).toBe(true);

    // Called off while Stripe was still making the payment: it's cancelled, not left live.
    const d = await s.book('14:00');
    fake.paymentIntents.create.mockImplementationOnce(async () => {
      await db.updateTable('sales').set({ status: 'void' }).where('appointment_id', '=', d.id).execute();
      return { id: 'pi_too_late', client_secret: 'x' };
    });
    expect((await s.as('POST', `/customer/appointments/${d.id}/deposit`)).error).toMatch(/just called off/);
    expect(fake.paymentIntents.cancel).toHaveBeenLastCalledWith('pi_too_late', {}, { stripeAccount: s.account });
  });

  it('asks for none until the shop can take cards, on phone-ins, or when set wrong', async () => {
    const s = await shop();
    const phoned = (await s.owner('POST', '/appointments', { service_id: s.cut, staff_id: s.ana, date: s.day, time: '09:00', name: 'Al', phone: '403 555 0102' })).body;
    expect(phoned.deposit).toBeUndefined();
    await db.updateTable('tenants').set({ stripe_ready: false }).where('id', '=', s.tenantId).execute();
    expect((await s.as('GET', `/public/${s.slug}`)).services[0].deposit).toBe('0');
    expect((await s.book('10:00')).deposit).toBeUndefined();
    const save = async (deposit: string) => (await s.owner('PUT', `/services/${s.cut}`, { name: 'Cut', minutes: 30, price: '40', deposit })).status;
    expect([await save('41'), await save('0.50'), await save('40')]).toEqual([400, 400, 200]);
  });
});
