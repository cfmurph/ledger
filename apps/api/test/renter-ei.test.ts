import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { db } from '../src/db.js';
import { EI_RATES, latestMonth, monthWeeks, renterEi, weekInsurable } from '../src/shop/renter-ei.js';
import { fromUnits } from '../src/shop/post.js';
import { caller, signup } from './helpers.js';

const app = buildApp();
afterAll(async () => {
  await app.close();
  await db.destroy();
});

describe('EI rules for chair renters', () => {
  it('puts every week in exactly one month, by its Saturday', () => {
    expect(monthWeeks('2026-12').map((w) => w.to)).toEqual(['2026-12-05', '2026-12-12', '2026-12-19', '2026-12-26']);
    expect(monthWeeks('2027-01')[0]).toEqual({ from: '2026-12-27', to: '2027-01-02' });
    const year = Array.from({ length: 12 }, (_, i) => monthWeeks(`2026-${String(i + 1).padStart(2, '0')}`)).flat();
    expect(year).toHaveLength(52);
    expect([latestMonth('2026-12-25'), latestMonth('2026-12-26'), latestMonth('2027-01-01')]).toEqual(['2026-11', '2026-12', '2026-12']);
  });

  it("uses days × 1/390 of the maximum, capped at 1/78 a week, and stops at the year's maximum", () => {
    expect([0, 1, 5, 7].map((d) => fromUnits(weekInsurable(d, '68900')))).toEqual(['0.0000', '177.0000', '883.0000', '883.0000']);
    const show = (e: ReturnType<typeof renterEi>) => [e.insurable, e.premium, e.employer].map(fromUnits);
    expect(show(renterEi({ days: [5, 3, 0, 7] }, EI_RATES['2026'], 0n))).toEqual(['2296.0000', '37.4200', '52.3900']);
    expect(show(renterEi({ net: '90000' }, EI_RATES['2026'], 0n))).toEqual(['68900.0000', '1123.0700', '1572.3000']); // the CRA's published maximum
    expect(show(renterEi({ net: '1000' }, EI_RATES['2026'], 684000000n))).toEqual(['500.0000', '8.1500', '11.4100']);
    expect(show(renterEi({ net: '1000' }, EI_RATES['2026'], 689000000n))).toEqual(['0.0000', '0.0000', '0.0000']);
  });
});

describe('recording EI for chair renters', () => {
  it("books both shares as the shop's cost, once a month, puts them on a T4, and can be undone", async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    const bo = (await call('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '800' })).body.id;
    const ana = (await call('POST', '/staff', { name: 'Ana', pay_type: 'commission', commission_pct: '50' })).body.id;
    const nia = (await call('POST', '/staff', { name: 'Nia', pay_type: 'booth_rent', rent_amount: '500', ei_applies: false })).body.id;
    await call('POST', `/barbers/${bo}/rent/charge`, { month: '2026-10' });

    const oct = (await call('GET', '/renter-ei?month=2026-10')).body;
    expect(oct).toMatchObject({ ready: true, rates: { rate: '1.63', max: '68900' }, renters: [{ name: 'Bo', days: [0, 0, 0, 0, 0], so_far: '0.0000', recorded: null }] });
    const missing = async () => (await call('GET', '/reports/tax-pack?year=2026')).body.checks.filter((c: string) => c.includes('rents a chair'));
    expect(await missing()).toEqual(["Bo rents a chair, but their EI isn't recorded for 2026-10 (Pay → EI for chair renters)."]);

    const body = { month: '2026-10', basis: 'days', days: [5, 5, 5, 5, 5], gross: '6000' };
    expect((await call('POST', `/barbers/${ana}/ei`, body)).body.error).toBe('Ana is an employee; EI is part of their payroll');
    expect((await call('POST', `/barbers/${nia}/ei`, body)).status).toBe(400);
    expect((await call('POST', `/barbers/${bo}/ei`, { ...body, days: [5] })).body.error).toBe('2026-10 has 5 weeks');
    expect((await call('POST', `/barbers/${bo}/ei`, { ...body, month: '2099-01' })).status).toBe(400); // not over yet
    expect((await call('POST', `/barbers/${bo}/ei`, { month: '2026-10', basis: 'net', net: '7000', gross: '6000' })).status).toBe(400);
    const row = (await call('POST', `/barbers/${bo}/ei`, body)).body;
    expect(row).toMatchObject({ insurable: '4415.0000', premium: '71.9600', employer_premium: '100.7400', days: 25 });
    expect((await call('POST', `/barbers/${bo}/ei`, body)).status).toBe(409);

    expect((await call('GET', '/payroll/remittance')).body).toMatchObject({ ei: '172.7000', total: '172.7000' });
    expect((await call('GET', '/reports/pnl?from=2026-10-01&to=2026-10-31')).body.rows ?? []).toContainEqual(expect.objectContaining({ code: '6310', amount: '172.7000' })); // in the month worked
    expect((await call('GET', '/barbers/statement?from=2026-10-01&to=2026-10-31')).body.find((r: { name: string }) => r.name === 'Bo').owed).toBe('0.0000'); // not taken from Bo
    expect((await call('GET', '/reports/tax-pack?year=2026')).body.renter_t4).toEqual([{ name: 'Bo', box83: '6000.0000', box24: '4415.0000', box18: '71.9600', employer_ei: '100.7400' }]);
    expect(await missing()).toEqual([]);

    expect((await call('POST', `/renter-ei/${row.id}/undo`)).status).toBe(200);
    expect((await call('POST', `/renter-ei/${row.id}/undo`)).status).toBe(409);
    expect((await call('GET', '/payroll/remittance')).body.total).toBe('0.0000');
    expect((await call('GET', '/reports/tax-pack?year=2026')).body.renter_t4).toEqual([]);

    // Past the yearly maximum there's nothing to pay, but the T4 still needs the earnings.
    await call('POST', `/barbers/${bo}/ei`, { month: '2026-09', basis: 'net', net: '80000', gross: '90000' });
    expect((await call('POST', `/barbers/${bo}/ei`, body)).body).toMatchObject({ insurable: '0.0000', entry_id: null });
    expect((await call('GET', '/reports/tax-pack?year=2026')).body.renter_t4[0]).toMatchObject({ box83: '96000.0000', box24: '68900.0000', box18: '1123.0700' });
  });

  it("counts a renter's days and takings from sales, dates it today when the month is locked, and stays in its shop", async () => {
    const s = await signup(app);
    const call = caller(app, s.cookie);
    const bo = (await call('POST', '/staff', { name: 'Bo', pay_type: 'booth_rent', rent_amount: '800' })).body.id;
    const cut = (await call('POST', '/services', { name: 'Cut', minutes: 30, price: '40' })).body.id;
    const gel = (await call('POST', '/products', { sku: 'GEL', name: 'Gel', price: '20' })).body.id;
    for (const tip of ['5', '0']) await call('POST', '/sales', { staff_id: bo, items: [{ service_id: cut }, { product_id: gel }], tip, method: 'cash' });
    const today = (await call('GET', '/close')).body.date as string;
    const sat = new Date(Date.parse(today) + (6 - new Date(today).getUTCDay()) * 86400000).toISOString().slice(0, 10);
    const now = (await call('GET', `/renter-ei?month=${sat.slice(0, 7)}`)).body;
    expect(now.renters[0].gross).toBe('85.0000'); // services and tips, not the shop's products or GST
    expect(now.renters[0].days[now.weeks.findIndex((w: { to: string }) => w.to === sat)]).toBe(1);

    await call('PUT', '/period-lock', { lockedThrough: '2026-10-31' });
    const row = (await call('POST', `/barbers/${bo}/ei`, { month: '2026-10', basis: 'net', net: '1000', gross: '1500' })).body;
    expect((await call('GET', `/reports/pnl?from=${today}&to=${today}`)).body.rows ?? []).toContainEqual(expect.objectContaining({ code: '6310' }));

    const other = caller(app, (await signup(app)).cookie);
    expect((await other('POST', `/renter-ei/${row.id}/undo`)).status).toBe(404);
    expect((await other('GET', '/reports/tax-pack?year=2026')).body.renter_t4).toEqual([]);
  });
});
